// 运行在扩展隔离世界：识别当前播放的视频，渲染信息面板
(() => {
  // 以下三项 inject.js 里也有一份，改动时两边一起改。不能抽成一个文件同时注入两个世界：
  // 同一个文件出现在 manifest 的两个 content_scripts 条目里时，Chrome 可能只注入一次，
  // 另一边拿不到定义直接报错（面板不出现、点图标也收不到消息）
  const SOURCE = 'dy-video-info-ext'; // window.postMessage 消息的来源标记
  const isId = (s) => typeof s === 'string' && /^\d{15,20}$/.test(s); // 作品 ID：目前都是 19 位数字
  // 忽略卡片悬停预览这类小尺寸播放器，只认主播放器：宽度至少为窗口的 1/4（且不小于 240px）。
  // 实测 1280 宽的窗口里精选卡片 314px、推荐流播放器 448px，原来固定 480px 的阈值会把小窗口里的推荐流漏掉。
  // 窗口在后台时 innerWidth 可能读到 0，这时用 360px。
  // 注意不能按"是否在可视区"判断：推荐流切换时新视频先开始播放，滑入动画结束前它还在可视区外
  function isMainPlayer(v) {
    const vw = window.innerWidth || document.documentElement.clientWidth;
    return v.getBoundingClientRect().width >= (vw ? Math.max(240, vw * 0.25) : 360);
  }
  const MAX_HISTORY = 50;
  // 缓存的视频数据上限：推荐流会预加载后面的视频，每条带着各清晰度的地址（约 10KB），
  // 不设上限的话长时间刷会一直涨。200 条足够覆盖预加载 + 浏览列表
  const MAX_ITEMS = 200;

  const items = new Map(); // awemeId -> info
  const history = []; // 最近浏览的 awemeId，最新的在前
  let currentId = null; // 页面当前播放的视频
  let pinnedId = null; // 用户在历史里点选查看的视频（null 表示跟随当前视频）
  let lastPlayedVideo = null;
  let lastDomSig = '';
  let clearConfirmUntil = 0;
  let renderPending = false;
  const selectedQuality = new Map(); // awemeId -> 用户选的清晰度 id（没选过就用默认档）
  let mainWorldId = null; // inject.js 通过 React 组件数据识别出的正在播放的视频
  let lastUnrecognized = false; // 上次检查时是否「有视频在播放但识别不出」
  let ui = null;

  // 抖音页面结构相关的选择器和属性都集中在这里（2026-10 在推荐流、精选、视频详情页上核对过）。
  // 抖音改版导致识别不到当前视频、或兜底文字取不到时，先检查这里。
  // 当前视频识别另有一条不依赖这些选择器的途径（inject.js 的 detectFromFiber），两者互为备份。
  const DOM = {
    activeVideo: '[data-e2e="feed-active-video"]', // 推荐流/弹层里当前激活的视频容器
    idAttrs: ['data-e2e-vid', 'data-e2e-aweme-id'], // 容器上存作品 ID 的属性
    feedItem: '[data-e2e="feed-item"]', // 推荐流的单个视频卡片（兜底文字的取值范围）
    detail: '[data-e2e="video-detail"]', // 视频详情页的主体
    desc: '[data-e2e="video-desc"]', // 推荐流里的文案（标题 + 话题）
    detailTitle: '[data-e2e="detail-video-info"] h1', // 详情页的标题
    nickname: '[data-e2e="feed-video-nickname"]', // 推荐流里的作者昵称（不是链接）
    avatarLink: 'a[data-e2e="video-avatar"][href*="/user/"]', // 推荐流里的头像（是作者主页链接）
    detailUserLinks: '[data-e2e="user-info"] a[href*="/user/"]', // 详情页作者区域里的主页链接
    detailTime: '[data-e2e="detail-video-publish-time"]', // 详情页发布时间
    feedTime: '.video-create-time', // 推荐流发布时间（相对时间，如「· 7月9日」）
  };
  const idSelector = (id) => DOM.idAttrs.map((a) => `[${a}="${id}"]`).join(',');

  // ---------- 接收 inject.js 的数据 ----------
  window.addEventListener('message', (e) => {
    if (e.source !== window || e.data?.source !== SOURCE) return;
    if (e.data.type === 'current') {
      // inject.js 从 React 组件数据里识别出的当前视频（不依赖 data-e2e），null 表示没有视频在播放
      mainWorldId = isId(e.data.id) ? e.data.id : null;
      tick();
      return;
    }
    if (e.data.type !== 'items') return;
    let touched = false;
    for (const info of e.data.items || []) {
      if (!info?.id) continue;
      items.delete(info.id); // 删了再放，让最新收到的排到末尾（按收到时间淘汰）
      items.set(info.id, info);
      if (info.id === currentId || info.id === pinnedId || history.includes(info.id)) touched = true;
    }
    pruneItems();
    if (touched) render();
  });

  // 超出上限时从最早收到的开始删，但保留浏览列表里的、正在播放的和正在查看的
  function pruneItems() {
    if (items.size <= MAX_ITEMS) return;
    const keep = new Set([...history, currentId, pinnedId]);
    for (const id of items.keys()) {
      if (items.size <= MAX_ITEMS) break;
      if (keep.has(id)) continue;
      items.delete(id);
      selectedQuality.delete(id);
    }
  }
  window.postMessage({ source: SOURCE, type: 'sync-request' }, window.location.origin);

  // 接口数据没拦截到时（最常见的是首屏视频：数据直接写在 HTML 里，不走接口），让 inject.js 补拉作品详情。
  // 先等 DETAIL_DELAY，给正常的接口响应一点时间；DETAIL_TIMEOUT 内没到算一次失败，
  // 超时后的重绘会再次调用 requestDetail 自动重试，最多 DETAIL_MAX_TRIES 次（偶发的网络失败不至于一直停在兜底）
  const DETAIL_DELAY = 1500;
  const DETAIL_TIMEOUT = 6000;
  const DETAIL_MAX_TRIES = 2;
  const detailRequests = new Map(); // awemeId -> { tries: 已发出的次数, at: 最近一次发出的时间（0 表示还在等 DETAIL_DELAY） }
  function requestDetail(id) {
    if (!id || items.has(id) || detailPending(id)) return;
    const req = detailRequests.get(id) || { tries: 0, at: 0 };
    if (req.tries >= DETAIL_MAX_TRIES) return;
    req.at = 0;
    detailRequests.delete(id); // 删了再放，超出上限时从最早的开始删
    detailRequests.set(id, req);
    if (detailRequests.size > MAX_ITEMS) detailRequests.delete(detailRequests.keys().next().value);
    setTimeout(() => {
      if (items.has(id)) return;
      req.tries++;
      req.at = Date.now();
      window.postMessage({ source: SOURCE, type: 'fetch-detail', id }, window.location.origin);
      setTimeout(() => !items.has(id) && render(), DETAIL_TIMEOUT); // 超时后重试，次数用完则把提示换成失败
    }, DETAIL_DELAY);
  }
  function detailPending(id) {
    const req = detailRequests.get(id);
    return !!req && (req.at === 0 || Date.now() - req.at < DETAIL_TIMEOUT);
  }

  // ---------- 识别当前视频 ----------
  function idFromAncestors(el) {
    while (el && el !== document.documentElement) {
      if (el.getAttribute) {
        for (const attr of DOM.idAttrs) {
          const id = el.getAttribute(attr);
          if (isId(id)) return id;
        }
      }
      el = el.parentElement;
    }
    return null;
  }

  function idFromUrl() {
    try {
      const u = new URL(location.href);
      const modal = u.searchParams.get('modal_id');
      if (isId(modal)) return modal;
      const m = u.pathname.match(/\/(?:video|note)\/(\d+)/);
      if (m && isId(m[1])) return m[1];
    } catch (e) {
      /* ignore */
    }
    return null;
  }

  function detectCurrentId() {
    // 1. 抖音自己维护的激活标记，切换视频时立即更新；弹层盖在推荐流上时，推荐流视频会被暂停，
    //    所以先取"里面有视频在播放"的那个
    const actives = [...document.querySelectorAll(DOM.activeVideo)];
    const playingActive = actives.find((a) => [...a.querySelectorAll('video')].some((v) => !v.paused));
    const activeId = playingActive && idFromAncestors(playingActive);
    if (activeId) return activeId;
    // 2. 从 React 组件数据识别的正在播放的视频（不依赖 data-e2e，抖音改了属性也能用）
    if (mainWorldId) return mainWorldId;
    // 3. 弹层视频（精选/搜索/主页点开视频）：?modal_id={id}；详情页：/video/{id}、/note/{id}
    const urlId = idFromUrl();
    if (urlId) return urlId;
    // 4. 没有视频在播放（暂停中）时，取激活标记
    for (let i = actives.length - 1; i >= 0; i--) {
      const id = idFromAncestors(actives[i]);
      if (id) return id;
    }
    // 5. 没有激活标记的页面：正在播放的主播放器，其次是最近播放过的
    for (const v of document.querySelectorAll('video')) {
      if (!v.paused && isMainPlayer(v)) {
        const id = idFromAncestors(v);
        if (id) return id;
      }
    }
    if (lastPlayedVideo && lastPlayedVideo.isConnected) return idFromAncestors(lastPlayedVideo);
    return null;
  }

  // 有主播放器在播放，但所有途径都识别不出作品 ID
  const unrecognizedPlaying = () => [...document.querySelectorAll('video')].some((v) => !v.paused && isMainPlayer(v));

  // 识别失败时在控制台打一次诊断信息（每个页面地址只打一次），方便排查是哪条途径失效了。
  // 推荐流切换视频时，新视频先播放、激活标记和 React 数据稍后才更新，会短暂识别不到，
  // 所以持续 FAILURE_DELAY 仍识别不到才打。诊断数据拼成 JSON 文本：扩展管理页的「错误」列表
  // 会收集 console.warn，但对象参数只显示成 [object Object]
  const FAILURE_DELAY = 2000;
  const reportedFailures = new Set();
  let failureTimer = null;
  function reportDetectFailure() {
    if (failureTimer || reportedFailures.has(location.href)) return;
    failureTimer = setTimeout(() => {
      failureTimer = null;
      if (reportedFailures.has(location.href) || detectCurrentId() || !unrecognizedPlaying()) return;
      reportedFailures.add(location.href);
      const diag = {
        url: location.href,
        activeVideoMarkers: document.querySelectorAll(DOM.activeVideo).length,
        idAttrElements: document.querySelectorAll(DOM.idAttrs.map((a) => `[${a}]`).join(',')).length,
        reactDetect: mainWorldId,
        playingVideos: [...document.querySelectorAll('video')]
          .filter((v) => !v.paused)
          .map((v) => Math.round(v.getBoundingClientRect().width)),
      };
      console.warn(`[抖音视频信息] 未能识别当前播放的视频 ${JSON.stringify(diag)}`);
    }, FAILURE_DELAY);
  }

  // 接口数据尚未到达时，从 DOM 尽量拼出信息兜底
  function scrapeFromDom(id) {
    const marked = document.querySelector(idSelector(id));
    const scope = marked?.closest(DOM.feedItem) || marked?.closest(DOM.detail) || marked || document;
    const text = (sel) => scope.querySelector(sel)?.innerText?.trim() || '';
    const descText = (text(DOM.desc) || text(DOM.detailTitle)).replace(/\s*(展开|收起)$/, '');
    const tags = [...new Set(descText.match(/#[^\s#@]+/g) || [])];
    const title = descText.replace(/#[^\s#@]+/g, ' ').replace(/\s+/g, ' ').trim();
    // 详情页的 user-info 里头像和昵称是两个指向主页的链接，头像那个没有文字，取有文字的那个
    const detailUserLink = [...scope.querySelectorAll(DOM.detailUserLinks)].find((a) => a.innerText.trim());
    const author = text(DOM.nickname).replace(/^@/, '') || detailUserLink?.innerText.trim() || '';
    const userLink =
      scope.querySelector(DOM.nickname)?.closest('a[href*="/user/"]') ||
      detailUserLink ||
      scope.querySelector(DOM.avatarLink); // 推荐流里昵称不是链接，头像本身是
    let authorUrl = '';
    try {
      if (userLink) authorUrl = new URL(userLink.href).origin + new URL(userLink.href).pathname;
    } catch (e) {
      /* ignore */
    }
    const time = (text(DOM.detailTime) || text(DOM.feedTime))
      .replace(/^发布时间[:：]\s*/, '')
      .replace(/^·\s*/, '');
    const video = scope.querySelector('video');
    const src = video?.currentSrc || video?.querySelector('source')?.src || '';
    const videoUrl = src && !src.startsWith('blob:') ? src : '';
    if (!title && !author) return null;
    return {
      id,
      title,
      tags,
      publishTime: time,
      author,
      authorUrl,
      videoUrl,
      videoUrls: videoUrl ? [videoUrl] : [],
      pageUrl: `https://www.douyin.com/video/${id}`,
      source: 'dom',
    };
  }

  // 返回的信息已按该视频所选清晰度替换好 quality / videoUrl（复制、播放都用这一份）
  function getInfo(id) {
    if (!id) return null;
    const info = items.get(id) || scrapeFromDom(id);
    return info && withQuality(info, selectedQuality.get(id));
  }

  function tick() {
    if (!ui) return; // 面板还没建好，或已经停用（见 teardown）
    // 补上下拉框操作期间推迟的重绘（失焦事件没触发时的兜底）
    if (renderPending && ui && !ui.root.activeElement?.matches?.('select.quality')) render();
    const id = detectCurrentId();
    // 一直识别不到时，「有没有视频在播放」变化了也要刷新提示文字
    if (!id && !pinnedId && ui) {
      const playing = unrecognizedPlaying();
      if (playing) reportDetectFailure();
      if (playing !== lastUnrecognized) {
        lastUnrecognized = playing;
        render();
      }
    }
    if (id === currentId) {
      // 接口数据到达后会在 message 回调里刷新；这里只处理 DOM 兜底内容（页面异步渲染）的变化
      if (id && !items.has(id) && !pinnedId) {
        const sig = JSON.stringify(scrapeFromDom(id));
        if (sig !== lastDomSig) {
          lastDomSig = sig;
          render();
        }
      }
      return;
    }
    currentId = id;
    if (id) {
      const i = history.indexOf(id);
      if (i >= 0) history.splice(i, 1);
      history.unshift(id);
      if (history.length > MAX_HISTORY) history.length = MAX_HISTORY;
    }
    render();
  }

  document.addEventListener(
    'play',
    (e) => {
      if (e.target instanceof HTMLVideoElement && isMainPlayer(e.target)) {
        lastPlayedVideo = e.target;
        tick();
      }
    },
    true
  );

  // ---------- 工具 ----------
  // 一次读多个键，返回 { key: value }；扩展上下文失效时返回空对象
  function storageGet(keys) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(keys, (r) => resolve(r || {}));
      } catch (e) {
        resolve({});
      }
    });
  }

  function storageSet(obj) {
    try {
      chrome.storage.local.set(obj);
    } catch (e) {
      /* 扩展上下文失效时忽略 */
    }
  }

  // ---------- UI ----------
  // 字段顺序、取值和字段行的渲染见 fields.js（和播放页共用）
  const { el, copyText, renderRows, withQuality, toText: fullText } = globalThis.DyInfoFields;

  // 贴边时让原页面让出右侧一列：body 变窄并加 transform，抖音那些 position: fixed 铺满窗口的元素
  // （顶栏、主容器、右侧评论栏、登录弹窗）会改以 body 为参照，跟着一起变窄。
  // 抖音各页面都在内部容器里滚动、文档本身不滚，所以可以锁住 html/body 的滚动；
  // 否则 fixed 元素会跟着文档一起滚走。面板宿主挂在 <html> 下，不受 body 变窄影响
  const DOCK_WIDTH = 380; // 也是 .panel 的宽度
  const PAGE_DOCK_STYLE = `
    html { overflow: hidden !important; }
    body {
      width: calc(100% - ${DOCK_WIDTH}px) !important; min-width: 0 !important; height: 100vh !important;
      overflow: hidden !important; transform: translateZ(0) !important;
    }
  `;

  const STYLE = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .panel {
      position: fixed; top: 80px; right: 24px; z-index: 2147483647;
      width: ${DOCK_WIDTH}px; max-height: calc(100vh - 40px); display: flex; flex-direction: column;
      font: 13px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
      color: #f2f2f4; background: rgba(22, 24, 35, 0.94);
      border: 1px solid rgba(255,255,255,0.12); border-radius: 10px;
      box-shadow: 0 8px 32px rgba(0,0,0,0.45); backdrop-filter: blur(8px);
    }
    .panel.hidden { display: none; }
    /* 贴边：固定在页面右侧占满整列高度。拖动留下的行内 left/top 要用 !important 盖掉，取消贴边后恢复原位置 */
    .panel.docked {
      top: 0 !important; right: 0 !important; bottom: 0; left: auto !important;
      max-height: none; border-radius: 0; border-width: 0 0 0 1px;
    }
    .panel.docked .head { cursor: default; }
    .panel.docked .list { max-height: 40vh; }
    .head {
      display: flex; align-items: center; gap: 6px; padding: 8px 10px;
      border-bottom: 1px solid rgba(255,255,255,0.08); cursor: move; user-select: none;
    }
    .head .t { flex: 1; font-weight: 600; font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .icon-btn {
      border: 0; background: transparent; color: #b4b5ba; cursor: pointer;
      font-size: 14px; width: 24px; height: 24px; border-radius: 6px; line-height: 24px; padding: 0;
    }
    .icon-btn:hover { background: rgba(255,255,255,0.1); color: #fff; }
    .icon-btn.on { color: #fe2c55; }
    .icon-btn svg { display: block; width: 14px; height: 14px; margin: auto; }
    .body { padding: 8px 10px 10px; overflow: auto; }
    .row { display: flex; align-items: flex-start; gap: 8px; padding: 6px 0; border-bottom: 1px dashed rgba(255,255,255,0.07); }
    .row:last-of-type { border-bottom: 0; }
    .label { flex: none; width: 56px; color: #8a8b91; }
    .value { flex: 1; min-width: 0; word-break: break-all; white-space: pre-wrap; }
    .value.empty { color: #5d5e64; }
    .value a { color: #6ab4ff; text-decoration: none; }
    .value a:hover { text-decoration: underline; }
    select.quality {
      width: 100%; font: inherit; font-size: 12px; color: #f2f2f4; background: #2a2c38;
      border: 1px solid rgba(255,255,255,0.18); border-radius: 5px; padding: 2px 4px; cursor: pointer;
    }
    select.quality:hover { border-color: #fe2c55; }
    .value.chips { display: flex; flex-wrap: wrap; gap: 6px; white-space: normal; }
    .chip {
      font-size: 12px; line-height: 20px; padding: 0 8px; border-radius: 10px; cursor: pointer;
      color: #6ab4ff; background: rgba(106,180,255,0.12); border: 1px solid transparent;
    }
    .chip:hover { border-color: #6ab4ff; }
    .chip.ok { color: #25c26e; background: rgba(37,194,110,0.14); border-color: #25c26e; }
    /* 最多 4 行：精简后的播放接口地址约 120 字符，能完整露出区分清晰度的 file_id */
    .value .url { font-size: 12px; display: -webkit-box; -webkit-line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden; }
    .copy {
      flex: none; border: 1px solid rgba(255,255,255,0.18); background: transparent; color: #d0d1d5;
      font-size: 12px; padding: 1px 8px; border-radius: 5px; cursor: pointer; line-height: 20px;
    }
    .copy:hover:not(:disabled) { border-color: #fe2c55; color: #fe2c55; }
    .copy:disabled { opacity: 0.35; cursor: not-allowed; }
    .copy.ok { border-color: #25c26e; color: #25c26e; }
    .actions { display: flex; gap: 8px; margin-top: 10px; }
    .btn {
      flex: 1; border: 0; border-radius: 6px; padding: 7px 0; cursor: pointer;
      font-size: 13px; font-weight: 600; color: #fff; background: rgba(255,255,255,0.12);
    }
    .btn:hover:not(:disabled) { background: rgba(255,255,255,0.2); }
    .btn.primary { background: #fe2c55; }
    .btn.primary:hover:not(:disabled) { background: #ff4468; }
    .btn:disabled { opacity: 0.4; cursor: not-allowed; }
    .hint { color: #8a8b91; padding: 14px 0; text-align: center; }
    .note { margin-top: 6px; font-size: 11px; color: #c9a227; }
    .sec-title {
      display: flex; align-items: center; gap: 10px; color: #8a8b91; font-size: 12px; margin-bottom: 6px;
    }
    .sec-title .grow { flex: 1; }
    .link { color: #6ab4ff; cursor: pointer; }
    .link:hover { text-decoration: underline; }
    .list {
      max-height: 210px; overflow: auto; border: 1px solid rgba(255,255,255,0.08); border-radius: 8px;
      background: rgba(255,255,255,0.03);
    }
    .list .empty-list { color: #5d5e64; padding: 12px; text-align: center; font-size: 12px; }
    .item {
      padding: 6px 8px; cursor: pointer; border-left: 3px solid transparent;
      border-bottom: 1px solid rgba(255,255,255,0.05);
    }
    .item:last-child { border-bottom: 0; }
    .item:hover { background: rgba(255,255,255,0.06); }
    .item.sel { background: rgba(254,44,85,0.14); border-left-color: #fe2c55; }
    .item .it-title { display: flex; gap: 6px; align-items: center; color: #e8e8ec; font-size: 12px; }
    .item .it-title span:first-child { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .item .it-sub { color: #8a8b91; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .tag-playing {
      flex: none; font-size: 10px; line-height: 16px; padding: 0 5px; border-radius: 4px;
      color: #fff; background: #fe2c55;
    }
    .info-sec { margin-top: 12px; padding-top: 10px; border-top: 1px solid rgba(255,255,255,0.1); }
    .toast {
      position: fixed; left: 50%; top: 24px; transform: translateX(-50%); z-index: 2147483647;
      background: rgba(0,0,0,0.85); color: #fff; padding: 6px 14px; border-radius: 6px; font-size: 13px;
      opacity: 0; transition: opacity .2s; pointer-events: none;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    .toast.show { opacity: 1; }
  `;

  // state：启动时一次读出的存储状态（dyInfoPos / dyInfoDocked / dyInfoHidden），面板直接按它创建，
  // 不会先以默认状态出现再跳变（贴边时页面也不会先全宽再变窄）
  function buildUI(state) {
    // 重新加载扩展后，旧版本的面板可能还留在页面上（旧脚本已和扩展断开），先移除，免得出现两个面板
    document.getElementById('dy-video-info-ext-host')?.remove();
    document.getElementById('dy-video-info-ext-dock')?.remove();
    const host = el('div', { id: 'dy-video-info-ext-host' });
    const root = host.attachShadow({ mode: 'open' });
    root.append(el('style', {}, STYLE));

    const titleEl = el('span', { class: 't' }, '抖音视频信息');
    // 贴边图标：窗口外框 + 右侧实心竖条
    const dockBtn = el('button', { class: 'icon-btn' });
    dockBtn.innerHTML =
      '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">' +
      '<rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5"/>' +
      '<rect x="9.5" y="2.75" width="4.75" height="10.5" fill="currentColor" stroke="none"/></svg>';
    // 关闭：隐藏面板（和点工具栏图标一样，状态会记住；再点工具栏图标可重新打开）
    const closeBtn = el('button', { class: 'icon-btn', title: '关闭（点工具栏图标可重新打开）' });
    closeBtn.innerHTML =
      '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">' +
      '<path d="M4 4l8 8M12 4l-8 8"/></svg>';
    closeBtn.addEventListener('click', () => setVisible(false));
    const head = el('div', { class: 'head' }, titleEl, dockBtn, closeBtn);
    // 上：视频列表；下：选中视频的信息
    const listHead = el('div', { class: 'sec-title' });
    const list = el('div', { class: 'list' });
    const content = el('div', { class: 'info-sec' });
    const body = el('div', { class: 'body' }, listHead, list, content);
    const panel = el('div', { class: 'panel' + (state.dyInfoHidden ? ' hidden' : '') }, head, body);
    const toast = el('div', { class: 'toast' });
    root.append(panel, toast);

    // 页面让位的样式只在贴边且面板显示时生效；面板隐藏（点工具栏图标）后把位置还给页面
    const pageStyle = el('style', { id: 'dy-video-info-ext-dock' });
    document.documentElement.append(pageStyle);
    function applyPageDock() {
      const has = (c) => panel.classList.contains(c);
      const css = has('docked') && !has('hidden') ? PAGE_DOCK_STYLE : '';
      if (pageStyle.textContent === css) return;
      pageStyle.textContent = css;
      window.dispatchEvent(new Event('resize')); // 让抖音按 JS 计算尺寸的部分（播放器等）重新布局
    }
    function setDocked(docked) {
      panel.classList.toggle('docked', docked);
      dockBtn.classList.toggle('on', docked);
      dockBtn.title = docked ? '取消贴边' : '贴到右侧（页面让出右侧位置）';
      applyPageDock();
    }
    setDocked(!!state.dyInfoDocked);
    dockBtn.addEventListener('click', () => {
      const docked = !panel.classList.contains('docked');
      setDocked(docked);
      storageSet({ dyInfoDocked: docked });
    });

    // 浮动位置限制在可视区内，至少露出标题栏的一截（80×40）。只改显示位置、不改存下的位置：
    // 在大窗口里拖到边上、换成小窗口后面板不会跑到可视区外拖不回来，回到大窗口又能回到原处
    const clampLeft = (left) => Math.max(0, Math.min(innerWidth - 80, left));
    const clampTop = (top) => Math.max(0, Math.min(innerHeight - 40, top));
    let savedPos = state.dyInfoPos;
    function placePanel() {
      if (!savedPos?.left || !innerWidth) return; // 窗口在后台时 innerWidth 可能读到 0
      const left = clampLeft(parseFloat(savedPos.left));
      const top = clampTop(parseFloat(savedPos.top));
      Object.assign(panel.style, { left: left + 'px', top: top + 'px', right: 'auto' });
    }
    placePanel();
    window.addEventListener('resize', placePanel);

    // 拖动（贴边时不能拖）
    let drag = null;
    head.addEventListener('mousedown', (e) => {
      if (e.target.closest('button') || panel.classList.contains('docked')) return;
      const r = panel.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (!drag) return;
      const left = clampLeft(e.clientX - drag.dx);
      const top = clampTop(e.clientY - drag.dy);
      Object.assign(panel.style, { left: left + 'px', top: top + 'px', right: 'auto' });
    });
    window.addEventListener('mouseup', () => {
      if (!drag) return;
      drag = null;
      savedPos = { left: panel.style.left, top: panel.style.top };
      storageSet({ dyInfoPos: savedPos });
    });

    // 挂在 <html> 而不是 <body> 下：贴边时 body 会变窄并成为 fixed 元素的参照，挂在里面会被一起挤压、裁掉
    document.documentElement.append(host);

    let toastTimer = 0;
    function showToast(msg) {
      toast.textContent = msg;
      toast.classList.add('show');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => toast.classList.remove('show'), 1500);
    }

    return { host, root, panel, listHead, list, content, showToast, applyPageDock, pageStyle };
  }

  function setVisible(visible) {
    if (!ui) return;
    ui.panel.classList.toggle('hidden', !visible);
    ui.applyPageDock();
    storageSet({ dyInfoHidden: !visible });
  }

  function openPlayer(info) {
    try {
      chrome.runtime.sendMessage({ type: 'open-player', info }, () => void chrome.runtime.lastError);
    } catch (e) {
      ui.showToast('扩展已更新，请刷新页面后再试');
    }
  }

  function renderInfo(info, id) {
    const frag = document.createDocumentFragment();
    if (!info) {
      let hint = '未检测到正在播放的视频';
      if (id) {
        hint = detailPending(id)
          ? `正在获取视频数据…（ID: ${id}）`
          : `没能获取到视频数据（ID: ${id}），可以刷新页面后重试`;
      } else if (unrecognizedPlaying()) {
        hint = '有视频在播放，但没能识别出是哪个作品：可能是直播或广告，也可能是抖音页面结构更新了。';
      }
      frag.append(el('div', { class: 'hint' }, hint));
      return frag;
    }
    frag.append(
      renderRows(info, {
        onQualityChange: (qualityId, select) => {
          selectedQuality.set(info.id, qualityId);
          select.blur();
          render();
        },
        // 操作下拉框期间推迟了重绘（见 render），失焦后补上
        onQualityBlur: () => renderPending && render(),
        onChipCopied: (text, ok) => ui.showToast(ok ? `已复制 ${text}` : '复制失败'),
      })
    );
    const playBtn = el('button', { class: 'btn primary' }, '▶ 播放');
    if (!info.videoUrl) playBtn.disabled = true;
    playBtn.addEventListener('click', () => openPlayer(info));
    const copyAll = el('button', { class: 'btn' }, '复制全部');
    copyAll.addEventListener('click', async () => {
      ui.showToast((await copyText(fullText(info))) ? '已复制全部信息' : '复制失败');
    });
    frag.append(el('div', { class: 'actions' }, playBtn, copyAll));
    if (info.source === 'dom') {
      frag.append(
        el(
          'div',
          { class: 'note' },
          detailPending(id)
            ? '接口数据未到达，正在补拉作品详情…当前为页面文本兜底'
            : '接口数据未到达，补拉作品详情也失败了，当前为页面文本兜底，视频地址可能缺失'
        )
      );
    }
    return frag;
  }

  function renderList(selectedId) {
    const copyAllLink = el('span', { class: 'link' }, '复制全部');
    copyAllLink.addEventListener('click', async () => {
      const text = history.map((id) => getInfo(id)).filter(Boolean).map(fullText).join('\n\n');
      ui.showToast(text && (await copyText(text)) ? `已复制 ${history.length} 条` : '没有可复制的内容');
    });
    const backLink = pinnedId && currentId ? el('span', { class: 'link' }, '回到播放中') : null;
    backLink?.addEventListener('click', () => {
      pinnedId = null;
      render();
    });
    // 清空需点两次确认，防止误触；正在播放的视频会保留在列表里
    // 确认状态放在模块级变量里，两次点击之间面板重绘也不会丢
    const confirming = Date.now() < clearConfirmUntil;
    const clearLink = el('span', { class: 'link', style: confirming ? 'color:#fe2c55' : '' }, confirming ? '确认清空？' : '清空');
    clearLink.addEventListener('click', () => {
      if (Date.now() >= clearConfirmUntil) {
        clearConfirmUntil = Date.now() + 3000;
        render();
        setTimeout(() => Date.now() >= clearConfirmUntil && render(), 3050);
        return;
      }
      clearConfirmUntil = 0;
      history.length = 0;
      if (currentId) history.push(currentId);
      pinnedId = null;
      render();
      ui.showToast('列表已清空');
    });
    const hasList = history.length > 0;
    ui.listHead.replaceChildren(
      ...[
        el('span', { class: 'grow' }, `视频列表（${history.length}）`),
        backLink,
        hasList ? copyAllLink : null,
        hasList ? clearLink : null,
      ].filter(Boolean)
    );

    const list = ui.list;
    const scrollTop = list.scrollTop;
    list.replaceChildren();
    if (!history.length) {
      list.append(el('div', { class: 'empty-list' }, '刷视频后，看过的视频会出现在这里'));
      return;
    }
    for (const id of history) {
      const info = getInfo(id);
      const sub = [info?.author, info?.publishTime].filter(Boolean).join(' · ') || `ID: ${id}`;
      // 文案只有话题时标题为空（话题已拆到标签里），列表里用标签代替；数据还没到才显示获取中
      const title = info ? info.title || (info.tags || []).join(' ') || '（无标题）' : '（数据获取中）';
      const item = el(
        'div',
        { class: 'item' + (id === selectedId ? ' sel' : ''), title: info ? title : id },
        el(
          'div',
          { class: 'it-title' },
          el('span', {}, title),
          id === currentId ? el('span', { class: 'tag-playing' }, '播放中') : null
        ),
        el('div', { class: 'it-sub' }, sub)
      );
      // 点当前播放的那条 = 恢复跟随播放；点其他条 = 固定显示该条
      item.addEventListener('click', () => {
        pinnedId = id === currentId ? null : id;
        render();
      });
      list.append(item);
    }
    list.scrollTop = scrollTop;
  }

  function render() {
    if (!ui) return;
    // 正在操作清晰度下拉框时重绘会把它关掉，先记下，等失焦后再刷新
    if (ui.root.activeElement?.matches?.('select.quality')) {
      renderPending = true;
      return;
    }
    renderPending = false;
    const id = pinnedId || currentId;
    requestDetail(id);
    const info = getInfo(id);
    renderList(id);
    ui.content.replaceChildren(renderInfo(info, id));
  }

  // ---------- 启动 ----------
  // 扩展被重新加载或更新后，这份脚本和扩展的联系就断了（chrome.runtime.id 变成 undefined）：
  // 收不到点图标的消息，也存不了状态。这时停下、移除面板并还原页面，
  // 由点图标时注入的新版本接手（见 background.js）
  const contextAlive = () => {
    try {
      return !!chrome.runtime?.id;
    } catch (e) {
      return false;
    }
  };
  let timer = 0;
  function teardown() {
    clearInterval(timer);
    ui?.host.remove();
    ui?.pageStyle.remove();
    ui = null;
  }

  let starting = false;
  async function init() {
    if (ui || starting) return;
    starting = true;
    ui = buildUI(await storageGet(['dyInfoPos', 'dyInfoDocked', 'dyInfoHidden']));
    tick();
    render();
    // 定时检查只在标签页可见时做，切回来时立即检查一次；播放事件（见上面的 play 监听）不受影响，
    // 后台连播切到下一条时照样会记进浏览列表
    timer = setInterval(() => {
      if (!contextAlive()) teardown();
      else if (!document.hidden) tick();
    }, 400);
    document.addEventListener('visibilitychange', () => !document.hidden && tick());
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();

  try {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg?.type !== 'toggle-panel') return;
      if (ui) setVisible(ui.panel.classList.contains('hidden'));
      sendResponse({ ok: true });
    });
  } catch (e) {
    /* ignore */
  }
})();
