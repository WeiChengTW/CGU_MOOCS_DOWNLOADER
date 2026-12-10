// 下載流程放在背景執行：popup 一關掉也不會中斷。
importScripts('page.js');

const names = new Map(); // 正規化後的網址 → 檔名
let running = false;

// 在 Chrome 決定檔名時套用我們的檔名（只靠 download() 的 filename 參數會被其他擴充功能蓋掉）
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  const filename = names.get(item.url);
  if (!filename) return suggest(); // 不是本插件的下載，不動它
  names.delete(item.url);
  suggest({ filename, conflictAction: 'uniquify' });
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'download' && !running) run(msg).finally(() => (running = false));
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const safe = (s) => s.replace(/[\\/:*?"<>|\r\n\t]/g, '_').replace(/[. ]+$/, '').trim() || 'file';

async function run({ tabId, cid, folder, picked }) {
  running = true;
  const overlay = (s) => chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: pageOverlay, args: [s] }).catch(() => {});
  try {
    await overlay({ title: '正在解析下載連結…', detail: `共 ${picked.length} 個講義\n下載完成前請勿操作此頁面、切換課程`, value: null });
    const [{ result }] = await chrome.scripting.executeScript({ target: { tabId }, func: pageResolve, args: [cid, picked] });

    const ids = [], notes = [];
    for (const r of result) {
      if (r.skip) { notes.push(`略過 ${r.title}：${r.skip}`); continue; }
      const ext = (r.filename || '').match(/\.\w{2,5}$/)?.[0] || '.pdf';
      const filename = `CGU_MOOCS/${safe(folder)}/${safe(r.title || r.filename)}${ext}`;
      const url = new URL(r.url).href; // 中文要先編碼，才會跟 Chrome 下載項目的 url 一致
      names.set(url, filename);
      ids.push(await chrome.downloads.download({ url, filename, conflictAction: 'uniquify' }));
    }

    // 輪詢進度（同時讓 service worker 保持存活）
    let items = [];
    while (ids.length) {
      items = (await Promise.all(ids.map((id) => chrome.downloads.search({ id })))).flat();
      const done = items.filter((i) => i.state !== 'in_progress').length;
      const total = items.reduce((a, i) => a + Math.max(i.totalBytes, 0), 0);
      const got = items.reduce((a, i) => a + i.bytesReceived, 0);
      const mb = (n) => (n / 1048576).toFixed(1);
      await overlay({
        title: `下載中 ${done} / ${ids.length}`,
        detail: `${mb(got)} / ${mb(total)} MB\n下載完成前請勿操作此頁面、切換課程`,
        value: total ? got / total : done / ids.length,
      });
      if (done === ids.length) break;
      await sleep(500);
    }

    for (const i of items) if (i.state === 'interrupted') notes.push(`失敗 ${i.filename || i.url}：${i.error}`);
    await overlay({ title: `完成：${ids.length - items.filter((i) => i.state === 'interrupted').length} 個檔案已下載`, detail: `存放在「下載/CGU_MOOCS/${safe(folder)}」\n${notes.join('\n')}`, value: 1 });
    if (!notes.length) { await sleep(2500); await overlay(null); } // 有略過/失敗就留著讓使用者看
  } catch (e) {
    await overlay({ title: '下載失敗', detail: String(e.message || e), value: 0 });
  }
}
