// 打开播放页；点击工具栏图标切换信息面板
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type !== 'open-player' || !msg.info) return;
  const url = chrome.runtime.getURL('player.html') + '#' + encodeURIComponent(JSON.stringify(msg.info));
  const props = { url };
  if (sender.tab) {
    props.index = sender.tab.index + 1;
    props.openerTabId = sender.tab.id;
  }
  chrome.tabs.create(props, () => sendResponse({ ok: !chrome.runtime.lastError }));
  return true;
});

// 点击工具栏图标：抖音页面上切换信息面板，其他页面新开一个抖音页面。
// activeTab 权限让点击的这一刻能读到当前标签页的地址、并能往这个标签页注入脚本（配合 scripting 权限）；
// 不需要 tabs 权限，安装时也不弹权限提示
const isDouyin = (url) => /^https:\/\/www\.douyin\.com\//.test(url || '');

chrome.action.onClicked.addListener((tab) => {
  if (!isDouyin(tab.url)) {
    chrome.tabs.create({ url: 'https://www.douyin.com/' });
    return;
  }
  chrome.tabs.sendMessage(tab.id, { type: 'toggle-panel' }, () => {
    if (!chrome.runtime.lastError) return;
    // 发送失败说明页面里没有面板脚本：重新加载或更新扩展后，已打开的页面不会自动注入。
    // 直接把脚本注入当前页面，不用刷新；注入失败才退回刷新
    injectPanel(tab.id).catch(() => chrome.tabs.reload(tab.id));
  });
});

async function injectPanel(tabId) {
  // 用户点图标是想看面板，先把「隐藏」状态清掉，面板注入后直接显示
  await chrome.storage.local.set({ dyInfoHidden: false });
  // 与 manifest 的 content_scripts 对应：页面主世界的接口拦截脚本 + 隔离世界的面板脚本。
  // inject.js 有防重复标记，页面里还留着之前加载的版本时会跳过（继续用旧版拦截）；
  // 之前已经加载过的接口数据拦截不到，当前视频靠补拉作品详情补上
  await chrome.scripting.executeScript({ target: { tabId }, files: ['inject.js'], world: 'MAIN' });
  await chrome.scripting.executeScript({ target: { tabId }, files: ['fields.js', 'content.js'] });
}
