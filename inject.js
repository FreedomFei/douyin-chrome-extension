// 运行在页面主世界（MAIN world），拦截抖音接口响应，提取作品信息后转发给 content.js
(() => {
  if (window.__DY_INFO_EXT_HOOKED__) return;
  window.__DY_INFO_EXT_HOOKED__ = true;

  // 以下三项 content.js 里也有一份（SOURCE、isId、isMainPlayer），改动时两边一起改；
  // 不抽成共用文件的原因见 content.js 开头
  const SOURCE = 'dy-video-info-ext';
  const isAwemeId = (s) => typeof s === 'string' && /^\d{15,20}$/.test(s);
  // 主播放器的最小宽度：窗口宽度的 1/4（至少 240px），后台时 innerWidth 可能为 0，用 360px
  function mainPlayerMinWidth() {
    const vw = window.innerWidth || document.documentElement.clientWidth;
    return vw ? Math.max(240, vw * 0.25) : 360;
  }
  const MAX_CACHE = 200; // 与 content.js 的 MAX_ITEMS 一致；只用于 content.js 晚启动时的全量同步
  const cache = new Map();

  const isTarget = (url) => typeof url === 'string' && url.includes('/aweme/');

  const pad = (n) => String(n).padStart(2, '0');
  function formatTime(sec) {
    if (!sec) return '';
    const d = new Date(sec * 1000);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function normalizeUrl(u) {
    if (!u || typeof u !== 'string') return '';
    if (u.startsWith('//')) u = 'https:' + u;
    return u.replace(/^http:\/\//, 'https://');
  }

  // 推荐流（tab/feed）返回的 CDN 地址带 tk=webid / ply_type，实测无论在不在抖音页面里都是 403，
  // 抖音自己只用另一套 DASH 地址播放；同一列表里带签名的 www.douyin.com/aweme/v1/play/ 地址才能直接播放。
  // 精选（module/feed）、详情页返回的 zjcdn 等 CDN 地址可直接播放。
  const isPlayApi = (url) => url.hostname === 'www.douyin.com' && /^\/aweme\/v1\/play\/?$/.test(url.pathname);
  const isSimplePlayApi = (url) => isPlayApi(url) && [...url.searchParams.keys()].join() === 'video_id,file_id';

  // 排序：可直接访问的 CDN(0) > 精简播放接口(1) > 带签名的完整播放接口(2，备用) > 带 token 的地址(3，有其他地址时去掉)
  function urlRank(u) {
    let url;
    try {
      url = new URL(u);
    } catch (e) {
      return 9;
    }
    if (url.searchParams.has('tk') || url.searchParams.has('ply_type')) return 3;
    if (isSimplePlayApi(url)) return 1;
    if (isPlayApi(url)) return 2;
    return 0;
  }

  // 签名播放接口地址很长（约 690 字符），不同清晰度之间前 190 多个字符完全相同，看起来像同一个链接。
  // 实测只保留 video_id + file_id 就能精确播放对应档位（不需要 Cookie / Referer），所以主线路用精简版；
  // 签名完整版原样保留作为备用线路，防止以后不带签名的形式失效。
  // 注意参数顺序：video_id 在前实测稳定，file_id 在前时偶发超时。
  function expandPlayApi(u) {
    try {
      const url = new URL(u);
      if (!isPlayApi(url) || isSimplePlayApi(url)) return [u];
      const videoId = url.searchParams.get('video_id');
      const fileId = url.searchParams.get('file_id');
      if (videoId && fileId) return [`https://www.douyin.com/aweme/v1/play/?video_id=${videoId}&file_id=${fileId}`, u];
    } catch (e) {
      /* ignore */
    }
    return [u];
  }

  function rankUrls(urls) {
    const sorted = [...new Set(urls.filter(Boolean).flatMap(expandPlayApi))].sort((a, b) => urlRank(a) - urlRank(b));
    const usable = sorted.filter((u) => urlRank(u) < 3);
    return usable.length ? usable : sorted;
  }

  // 收集播放地址：优先 H.264（兼容性最好），再按码率从高到低，最后才是带水印的下载地址
  // bit_rate 里 format 为 dash 的是音视频分离的分片流（无声音），不能直接播放，排除掉
  function collectVideoUrls(video) {
    if (!video) return [];
    const urls = [];
    const push = (addr) => (addr?.url_list || []).forEach((u) => urls.push(normalizeUrl(u)));
    push(video.play_addr_h264);
    const bitRates = (video.bit_rate || [])
      .filter((b) => (b.format || 'mp4') === 'mp4')
      .sort((a, b) => (b.bit_rate || 0) - (a.bit_rate || 0));
    bitRates.filter((b) => b.is_h265 !== 1).forEach((b) => push(b.play_addr));
    push(video.play_addr);
    bitRates.filter((b) => b.is_h265 === 1).forEach((b) => push(b.play_addr));
    push(video.download_addr);
    return rankUrls(urls);
  }

  function formatSize(bytes) {
    if (!bytes) return '';
    const mb = bytes / 1048576;
    return mb >= 1024 ? `${(mb / 1024).toFixed(1)}GB` : `${Math.max(1, Math.round(mb))}MB`;
  }

  // bit_rate 单位是 bps
  function formatBitrate(bps) {
    if (!bps) return '';
    return bps >= 1e6 ? `${(bps / 1e6).toFixed(1)}Mbps` : `${Math.round(bps / 1000)}kbps`;
  }

  // 清晰度列表：只取 mp4（dash 无声音），同一分辨率+编码只留码率最高的一档；
  // 按分辨率从高到低排，同分辨率 H.264 在前（H.265 在部分浏览器里无法解码）。
  // 说明文字形如「1080P60 · H.264 · 354MB · 3.1Mbps」；接口没给文件大小时用 码率×时长 估算并标「约」
  function collectQualities(video) {
    if (!video) return [];
    const best = new Map();
    const add = (addr, { codec, fps = 0, bitRate = 0, gear = '' }) => {
      const urls = rankUrls((addr?.url_list || []).map(normalizeUrl));
      if (!urls.length) return;
      const width = addr.width || 0;
      const height = addr.height || 0;
      const res = Math.min(width, height) || Number(gear.match(/(\d{3,4})/)?.[1]) || 0;
      const key = `${res}p-${codec}`;
      const prev = best.get(key);
      if (prev && prev.bitRate >= bitRate) return;
      const resText = res >= 2160 ? '4K' : res ? `${res}P` : '默认';
      const durationMs = video.duration || 0;
      const size = addr.data_size || 0;
      const estimated = !size && bitRate && durationMs ? (bitRate * durationMs) / 8000 : 0;
      const sizeText = size ? formatSize(size) : estimated ? `约${formatSize(estimated)}` : '';
      const name = `${resText}${fps >= 50 ? fps : ''} · ${codec}`; // 短名，如「1080P60 · H.264」，用于线路列表
      const label = [name, sizeText, formatBitrate(bitRate)].filter(Boolean).join(' · ');
      best.set(key, { id: key, name, label, res, codec, fps, bitRate, width, height, size: size || estimated, urls });
    };
    for (const b of video.bit_rate || []) {
      if ((b.format || 'mp4') !== 'mp4') continue;
      add(b.play_addr, { codec: b.is_h265 === 1 ? 'H.265' : 'H.264', fps: b.FPS, bitRate: b.bit_rate, gear: b.gear_name });
    }
    if (!best.size) add(video.play_addr_h264 || video.play_addr, { codec: 'H.264' });
    return [...best.values()].sort((a, b) => b.res - a.res || a.codec.localeCompare(b.codec) || b.bitRate - a.bitRate);
  }

  function extractTags(aweme) {
    const tags = [];
    for (const t of aweme.text_extra || []) {
      if (t && t.hashtag_name) tags.push('#' + t.hashtag_name);
    }
    if (!tags.length) {
      const text = `${aweme.desc || ''} ${aweme.caption || ''}`;
      (text.match(/#[^\s#@]+/g) || []).forEach((t) => tags.push(t));
    }
    return [...new Set(tags)];
  }

  function stripTags(text, tags) {
    let s = text || '';
    for (const t of tags) s = s.split(t).join(' ');
    s = s.replace(/#[^\s#@]+/g, ' ');
    return s.replace(/\s+/g, ' ').trim();
  }

  function normalize(a) {
    const tags = extractTags(a);
    let title = stripTags(a.desc, tags) || (a.item_title || a.preview_title || '').trim();
    const episode = a.mix_info?.statis?.current_episode;
    if (episode) title = title ? `第${episode}集 | ${title}` : `第${episode}集`;
    const qualities = collectQualities(a.video);
    const defaultQuality = qualities.find((q) => q.codec === 'H.264') || qualities[0];
    // 有清晰度时只用默认档位自己的线路（同一文件的不同镜像），不再混入其他档位的地址；
    // 没有清晰度数据时才退回到全部候选地址
    const videoUrls = defaultQuality ? defaultQuality.urls : collectVideoUrls(a.video);
    const isImage = !videoUrls.length && Array.isArray(a.images) && a.images.length > 0;
    return {
      id: String(a.aweme_id),
      title,
      desc: a.desc || '',
      tags,
      createTime: a.create_time || 0,
      publishTime: formatTime(a.create_time),
      author: a.author?.nickname || '',
      authorSecUid: a.author?.sec_uid || '',
      authorUrl: a.author?.sec_uid ? `https://www.douyin.com/user/${a.author.sec_uid}` : '',
      videoUrl: videoUrls[0] || '',
      videoUrls,
      qualities,
      defaultQualityId: defaultQuality?.id || '',
      cover: normalizeUrl(a.video?.cover?.url_list?.[0] || a.video?.origin_cover?.url_list?.[0] || ''),
      duration: a.video?.duration || a.duration || 0,
      mixName: a.mix_info?.mix_name || '',
      isImage,
      pageUrl: `https://www.douyin.com/${isImage ? 'note' : 'video'}/${a.aweme_id}`,
      source: 'api',
    };
  }

  // 递归查找响应里的作品对象（aweme_detail / aweme_list / data[].aweme_info 等结构都能覆盖）
  function collect(node, out, depth) {
    if (!node || typeof node !== 'object' || depth > 8) return;
    if (Array.isArray(node)) {
      for (const x of node) collect(x, out, depth + 1);
      return;
    }
    if (node.aweme_id != null && node.author && ('desc' in node || node.video)) {
      out.push(node);
      return;
    }
    for (const k in node) {
      const v = node[k];
      if (v && typeof v === 'object') collect(v, out, depth + 1);
    }
  }

  // 不同接口返回的字段完整度不同（例如有的不带播放地址或合集信息），新数据缺失的字段沿用旧值
  function merge(prev, next) {
    if (!prev) return next;
    const out = { ...next };
    for (const k in prev) {
      const v = out[k];
      if (v === '' || v === 0 || v == null || (Array.isArray(v) && !v.length)) out[k] = prev[k];
    }
    if (!next.mixName && prev.mixName) out.title = prev.title;
    return out;
  }

  function post(items) {
    window.postMessage({ source: SOURCE, type: 'items', items }, window.location.origin);
  }

  function handle(data) {
    const raw = [];
    collect(data, raw, 0);
    if (!raw.length) return;
    const items = [];
    for (const a of raw) {
      try {
        const info = merge(cache.get(String(a.aweme_id)), normalize(a));
        cache.delete(info.id);
        cache.set(info.id, info);
        items.push(info);
      } catch (e) {
        /* ignore single item */
      }
    }
    while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
    if (items.length) post(items);
  }

  function handleText(text) {
    if (!text || (text[0] !== '{' && text[0] !== '[')) return;
    try {
      handle(JSON.parse(text));
    } catch (e) {
      /* not json */
    }
  }

  // ---- fetch ----
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      const p = origFetch.apply(this, arguments);
      try {
        const url = typeof input === 'string' ? input : input?.url || String(input);
        if (isTarget(url)) {
          p.then((res) => {
            res.clone().text().then(handleText).catch(() => {});
          }).catch(() => {});
        }
      } catch (e) {
        /* ignore */
      }
      return p;
    };
  }

  // ---- XMLHttpRequest ----
  const XHR = XMLHttpRequest.prototype;
  const origOpen = XHR.open;
  const origSend = XHR.send;
  XHR.open = function (method, url) {
    try {
      this.__dyInfoUrl = String(url);
    } catch (e) {
      /* ignore */
    }
    return origOpen.apply(this, arguments);
  };
  XHR.send = function () {
    if (isTarget(this.__dyInfoUrl)) {
      this.addEventListener('load', function () {
        try {
          if (this.responseType === '' || this.responseType === 'text') handleText(this.responseText);
          else if (this.responseType === 'json' && this.response) handle(this.response);
        } catch (e) {
          /* ignore */
        }
      });
    }
    return origSend.apply(this, arguments);
  };

  // ---- 识别当前播放的视频：不依赖 data-e2e 属性的备用途径 ----
  // 抖音页面是 React 渲染的：从正在播放的主播放器往上找最近的 React 组件，
  // 沿组件树向上，props 里第一个"像作品"的对象（有 awemeId/aweme_id 且带 video 或 desc）就是当前视频。
  // 不依赖具体的 props 名（实测推荐流和详情页里叫 awemeInfo / item），只依赖 React 的 __reactFiber$ 约定。
  // 只能在页面主世界里做：隔离世界的 content.js 看不到页面脚本挂在 DOM 上的属性。
  const awemeIdOf = (o) =>
    o && typeof o === 'object' ? (isAwemeId(o.awemeId) ? o.awemeId : isAwemeId(o.aweme_id) ? o.aweme_id : null) : null;

  function fiberOf(el) {
    for (; el; el = el.parentElement) {
      const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
      if (key) return el[key];
    }
    return null;
  }

  // 只看主播放器，有多个时从最宽的开始
  function detectFromFiber() {
    const min = mainPlayerMinWidth();
    const videos = [...document.querySelectorAll('video')]
      .map((v) => ({ v, w: v.getBoundingClientRect().width }))
      .filter((x) => !x.v.paused && x.w >= min)
      .sort((a, b) => b.w - a.w);
    for (const { v } of videos) {
      let fiber = fiberOf(v);
      for (let depth = 0; fiber && depth < 30; depth++, fiber = fiber.return) {
        const props = fiber.memoizedProps;
        if (!props || typeof props !== 'object') continue;
        for (const k in props) {
          const o = props[k];
          const id = awemeIdOf(o);
          if (id && (o.video || 'desc' in o)) return id;
        }
      }
    }
    return null;
  }

  let lastFiberId;
  function reportCurrent() {
    let id = null;
    try {
      id = detectFromFiber();
    } catch (e) {
      /* React 内部结构变化时静默失败，content.js 还有其他识别途径 */
    }
    if (id === lastFiberId) return;
    lastFiberId = id;
    window.postMessage({ source: SOURCE, type: 'current', id }, window.location.origin);
  }
  // 定时检查只在标签页可见时做（每次都要遍历 React 组件树）；切回来时立即检查一次。
  // 播放/暂停事件不受影响，后台连播切到下一条时照样会上报
  setInterval(() => !document.hidden && reportCurrent(), 500);
  document.addEventListener('visibilitychange', () => !document.hidden && reportCurrent());
  document.addEventListener('play', () => setTimeout(reportCurrent, 0), true);
  document.addEventListener('pause', () => setTimeout(reportCurrent, 0), true);

  // 补拉作品详情：content.js 发现某个视频没有接口数据时请求（首屏视频的数据直接写在 HTML 里，不走接口）。
  // 必须调用页面当前的 window.fetch：抖音的安全 SDK 包装了它，会给请求加签名；
  // 用原生 fetch 直接请求会被 403（Blocked by ArgusSecurityPlugin）。
  // 地址里带 /aweme/，响应会经过上面的 fetch 拦截，和普通接口数据走同一套处理
  const DETAIL_API = '/aweme/v1/web/aweme/detail/?device_platform=webapp&aid=6383&channel=channel_pc_web&aweme_id=';
  // 只去掉同一个视频同时发出的重复请求；重试次数由 content.js 控制
  const detailInFlight = new Set();
  function fetchDetail(id) {
    if (!isAwemeId(id) || cache.has(id) || detailInFlight.has(id)) return;
    detailInFlight.add(id);
    try {
      window
        .fetch(DETAIL_API + id, { credentials: 'include' })
        .catch(() => {})
        .finally(() => detailInFlight.delete(id));
    } catch (e) {
      detailInFlight.delete(id);
    }
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window || e.data?.source !== SOURCE) return;
    if (e.data.type === 'fetch-detail') {
      fetchDetail(e.data.id);
      return;
    }
    // content.js 启动较晚或重新注入时，请求一次全量同步
    if (e.data.type !== 'sync-request') return;
    if (cache.size) post([...cache.values()]);
    if (lastFiberId) window.postMessage({ source: SOURCE, type: 'current', id: lastFiberId }, window.location.origin);
  });
})();
