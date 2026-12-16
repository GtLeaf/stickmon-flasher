import { account, updateEntry } from './account-api.mjs';

// 不阻塞首页、试玩或刷机。浏览器从历史缓存还原时也要同步登录状态。
async function refresh() {
  try { updateEntry((await account('entry')).user); }
  catch { updateEntry(null); }
}
refresh();
window.addEventListener('pageshow', event => { if (event.persisted) refresh(); });
window.addEventListener('load', () => {
  if (['#dbg-entry', '#detect-entry'].includes(location.hash)) {
    document.getElementById(location.hash.slice(1)).click();
  }
});
