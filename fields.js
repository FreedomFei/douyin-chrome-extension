// 视频信息字段配置和字段行渲染：信息面板（content.js）和播放页（player.js）共用。
// 显示顺序、「复制全部」的文本顺序、每行的样子都以这里为准，调整字段只改这一个文件。
// 前四项按引用出处的顺序排；视频地址会过期且紧挨着「播放」按钮，放最后。
(() => {
  const FIELDS = Object.freeze([
    { key: 'title', label: '标题' },
    // optional：值为空时整行不显示，「复制全部」里也不写（大多数视频不属于合集）
    { key: 'mixName', label: '合集', optional: true },
    // 显示昵称，点击打开作者主页；单独复制的是昵称，「复制全部」里另起一行写主页地址（有地址时才写）
    { key: 'author', label: '作者', hrefKey: 'authorUrl', hrefLabel: '作者主页' },
    { key: 'publishTime', label: '发布时间' },
    { key: 'pageUrl', label: '来源', link: true },
    { key: 'tags', label: '标签', chips: true }, // 每个标签显示成可单独点击复制的小块
    // 有多档清晰度时显示成下拉框；值是所选档位的说明，下面「视频」跟着显示该档位的地址。
    // 行尾「复制」复制的是所选档位的视频链接（copyKey），「复制全部」里仍写档位说明，避免链接重复出现
    { key: 'quality', label: '清晰度', select: 'qualities', copyKey: 'videoUrl' },
    { key: 'videoUrl', label: '视频', link: true },
  ]);

  // 当前浏览器能否解码 H.265。必须带完整的 profile/level：只写 codecs="hvc1" 时
  // 即使支持也会返回空字符串（实测），带上 hvc1.1.6.L93.B0 才会返回 probably
  let hevc = null;
  function hevcSupported() {
    if (hevc !== null) return hevc;
    try {
      const v = document.createElement('video');
      hevc =
        ['hvc1.1.6.L93.B0', 'hev1.1.6.L93.B0'].some((c) => v.canPlayType(`video/mp4; codecs="${c}"`) !== '') ||
        !!globalThis.MediaSource?.isTypeSupported?.('video/mp4; codecs="hvc1.1.6.L93.B0"');
    } catch (e) {
      hevc = false;
    }
    return hevc;
  }

  // 清晰度下拉框的选项：浏览器支持 H.265 时原样显示；不支持时把 H.265 档位挪到最后并注明
  function qualityOptions(info) {
    const ok = hevcSupported();
    const opts = (info?.qualities || []).map((q) => {
      const unsupported = !ok && q.codec === 'H.265';
      return { id: q.id, text: unsupported ? `${q.label}（当前浏览器不支持）` : q.label, unsupported };
    });
    return ok ? opts : [...opts.filter((o) => !o.unsupported), ...opts.filter((o) => o.unsupported)];
  }

  // 按所选清晰度生成要展示的信息：quality = 档位说明，videoUrl/videoUrls = 该档位的地址
  function withQuality(info, qualityId) {
    const list = info?.qualities || [];
    if (!list.length) return info;
    const q = list.find((x) => x.id === qualityId) || list.find((x) => x.id === info.defaultQualityId) || list[0];
    return { ...info, qualityId: q.id, quality: q.label, videoUrl: q.urls[0], videoUrls: q.urls };
  }

  function value(info, field) {
    if (!info) return '';
    if (field.key === 'tags') return (info.tags || []).join(' ');
    return info[field.key] || '';
  }

  // 行尾「复制」按钮复制的内容：配了 copyKey 时复制那个字段，否则复制显示的值
  function copyValue(info, field) {
    if (!info) return '';
    return field.copyKey ? info[field.copyKey] || '' : value(info, field);
  }

  // 字段要渲染成链接时的目标地址：hrefKey 指向另一个字段（如作者主页），link 表示值本身就是地址
  function href(info, field) {
    if (!info) return '';
    if (field.hrefKey) return info[field.hrefKey] || '';
    return field.link ? value(info, field) : '';
  }

  // 「复制全部」的文本：每个字段一行；配了 hrefLabel 的字段紧跟一行它的链接地址（没有地址时省掉这一行）
  function toText(info) {
    const lines = [];
    for (const f of FIELDS) {
      if (f.optional && !value(info, f)) continue;
      lines.push(`${f.label}：${value(info, f)}`);
      const url = f.hrefLabel && href(info, f);
      if (url) lines.push(`${f.hrefLabel}：${url}`);
    }
    return lines.join('\n');
  }

  // ---------- 字段行渲染 ----------
  // 结构：div.row[data-key] > div.label + div.value + button.copy。
  // 值的几种形态：清晰度下拉框（select.quality）、标签小块（.value.chips > span.chip）、链接（a，地址类加 url）、
  // 普通文字（空值显示「—」并加 empty）。两边的样式各自写在面板的 STYLE 和 player.css 里

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') node.className = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v);
    }
    for (const c of children) if (c != null) node.append(c);
    return node;
  }

  // 优先用剪贴板接口；页面没有焦点等情况下会失败，退回 execCommand
  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;top:-1000px;opacity:0;';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    }
  }

  // 复制按钮的反馈：文字换成「已复制」/「复制失败」，成功时加 ok 样式，1.2 秒后恢复
  const flashTimers = new WeakMap();
  function flashButton(btn, ok) {
    if (!btn.dataset.label) btn.dataset.label = btn.textContent;
    btn.textContent = ok ? '已复制' : '复制失败';
    btn.classList.toggle('ok', ok);
    clearTimeout(flashTimers.get(btn));
    flashTimers.set(
      btn,
      setTimeout(() => {
        btn.textContent = btn.dataset.label;
        btn.classList.remove('ok');
      }, 1200)
    );
  }

  function copyButton(text) {
    const btn = el('button', { class: 'copy' }, '复制');
    btn.disabled = !text;
    btn.addEventListener('click', async () => flashButton(btn, await copyText(text)));
    return btn;
  }

  // 单个标签小块：点击只复制这一个标签，行尾的「复制」按钮仍复制全部标签
  function chip(text, onCopied) {
    const node = el('span', { class: 'chip', title: '点击复制' }, text);
    node.addEventListener('click', async () => {
      const ok = await copyText(text);
      node.classList.toggle('ok', ok);
      setTimeout(() => node.classList.remove('ok'), 1200);
      onCopied?.(text, ok);
    });
    return node;
  }

  function valueNode(info, field, opts) {
    const text = value(info, field);
    const options = field.select ? qualityOptions(info) : [];
    if (options.length > 1) {
      const select = el(
        'select',
        { class: 'quality' },
        ...options.map((o) => {
          const opt = el('option', { value: o.id }, o.text);
          opt.selected = o.id === info.qualityId;
          return opt;
        })
      );
      select.addEventListener('change', () => opts.onQualityChange?.(select.value, select));
      if (opts.onQualityBlur) select.addEventListener('blur', opts.onQualityBlur);
      return el('div', { class: 'value' }, select);
    }
    const list = info[field.key];
    if (field.chips && list?.length) {
      return el('div', { class: 'value chips' }, ...list.map((t) => chip(t, opts.onChipCopied)));
    }
    const url = href(info, field);
    if (text && url) {
      const a = el('a', { href: url, target: '_blank', rel: 'noreferrer', title: url }, text);
      if (field.link) a.className = 'url';
      return el('div', { class: 'value' }, a);
    }
    if (field.key === 'videoUrl' && info.isImage) return el('div', { class: 'value empty' }, '图文作品，无视频');
    return el('div', { class: 'value' + (text ? '' : ' empty') }, text || '—');
  }

  // 生成全部字段行（空的 optional 字段整行跳过）。opts 里放两边不同的交互：
  //   onQualityChange(id, select)：切换清晰度；onQualityBlur()：下拉框失焦；
  //   onChipCopied(text, ok)：点击单个标签复制之后（面板用它弹提示）
  function renderRows(info, opts = {}) {
    const frag = document.createDocumentFragment();
    for (const f of FIELDS) {
      if (f.optional && !value(info, f)) continue;
      frag.append(
        el('div', { class: 'row', 'data-key': f.key }, el('div', { class: 'label' }, f.label), valueNode(info, f, opts), copyButton(copyValue(info, f)))
      );
    }
    return frag;
  }

  globalThis.DyInfoFields = Object.freeze({
    renderRows,
    toText,
    withQuality,
    hevcSupported,
    el,
    copyText,
    flashButton,
  });
})();
