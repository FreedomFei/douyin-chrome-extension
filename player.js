(() => {
  let info = {};
  try {
    info = JSON.parse(decodeURIComponent(location.hash.slice(1)));
  } catch (e) {
    /* ignore */
  }

  const $ = (id) => document.getElementById(id);
  const video = $('video');
  const errorBox = $('error');
  const lineSelect = $('line');

  // 字段顺序、取值和字段行的渲染见 fields.js（和信息面板共用）
  const { toText, withQuality, hevcSupported, renderRows, copyText, flashButton } = globalThis.DyInfoFields;

  const qualities = info.qualities || [];
  let qualityId = info.qualityId; // 面板里选好的清晰度
  let urls = []; // 当前清晰度的各条线路
  let index = 0; // 当前线路

  // 当前展示的信息：清晰度按所选档位，「视频」显示当前线路的地址
  const current = () => ({ ...withQuality(info, qualityId), videoUrl: urls[index] || '' });
  const currentQuality = () => qualities.find((q) => q.id === current().qualityId);

  const pageTitle = info.title || (info.tags || []).join(' ');
  document.title = pageTitle ? `${pageTitle} - 视频播放` : '视频播放';
  if (info.cover) video.poster = info.cover;

  // 每次换清晰度或线路都会重新生成（「视频」一行显示当前线路的地址）
  function renderFields() {
    $('fields').replaceChildren(renderRows(current(), { onQualityChange: (id) => setQuality(id, true) }));
  }

  // 线路名：CDN 显示域名；播放接口区分精简版和带签名的备用版（两者域名相同，不区分会看着像重复）
  function lineName(u) {
    try {
      const url = new URL(u);
      if (url.hostname === 'www.douyin.com' && url.pathname.startsWith('/aweme/v1/play')) {
        return url.searchParams.has('sign') || url.searchParams.has('biz_sign') ? '抖音播放接口（签名备用）' : '抖音播放接口';
      }
      return url.hostname;
    } catch (e) {
      return u;
    }
  }

  // 切换清晰度：换成该档位的线路列表，keepTime 时从当前进度继续播放
  function setQuality(id, keepTime) {
    qualityId = id;
    const cur = withQuality(info, qualityId);
    urls = cur.videoUrls?.length ? cur.videoUrls : cur.videoUrl ? [cur.videoUrl] : [];
    // 线路名后面带上当前清晰度的短名（旧数据没有 name 时退回完整说明）
    const q = qualities.find((x) => x.id === cur.qualityId);
    const qualityText = q ? ` · ${q.name || q.label}` : '';
    lineSelect.replaceChildren(
      ...urls.map((u, i) => new Option(`${i + 1}. ${lineName(u)}${qualityText}`, String(i)))
    );
    if (urls.length) play(0, keepTime);
    else {
      renderFields();
      errorBox.hidden = false;
      errorBox.textContent = '没有可用的视频地址';
      $('rawLink').hidden = true;
    }
  }

  function play(i, keepTime) {
    const resumeAt = keepTime ? video.currentTime : 0;
    index = i;
    lineSelect.value = String(i);
    errorBox.hidden = true;
    $('rawLink').hidden = false;
    $('rawLink').href = urls[i];
    video.src = urls[i];
    if (resumeAt) video.addEventListener('loadedmetadata', () => (video.currentTime = resumeAt), { once: true });
    renderFields(); // 「视频」一行显示当前线路的地址
    video.play().catch(() => {
      /* 自动播放被拦截时由用户手动点击播放 */
    });
  }

  lineSelect.addEventListener('change', () => play(Number(lineSelect.value), true));

  video.addEventListener('error', () => {
    if (index + 1 < urls.length) {
      play(index + 1, true);
      return;
    }
    errorBox.hidden = false;
    errorBox.textContent =
      currentQuality()?.codec === 'H.265' && !hevcSupported()
        ? '当前清晰度是 H.265 编码，这个浏览器不支持解码，请换一个 H.264 的清晰度。'
        : '所有线路都无法播放：视频地址可能已过期，请回到抖音页面重新点击「播放」。';
  });

  setQuality(qualityId, false);

  $('copyAll').addEventListener('click', async (e) => flashButton(e.currentTarget, await copyText(toText(current()))));
})();
