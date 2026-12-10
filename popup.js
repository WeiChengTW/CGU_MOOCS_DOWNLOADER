// popup：選課程、勾講義；實際下載交給 background.js（popup 關掉也不會中斷）。page* 函式在 page.js。

const $ = (s) => document.querySelector(s);
const status = (t) => ($('#status').textContent = t);
let tabId, items = [];

// 在已登入的 moocs 分頁裡執行（沿用該頁 cookie）
async function inPage(func, ...args) {
  const [r] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  return r.result;
}

// ---- popup UI ----

async function loadItems() {
  const cid = $('#course').value;
  $('#items').textContent = '';
  $('#go').disabled = true;
  if (!cid) return;
  status('讀取教材清單…');
  items = await inPage(pageListItems, cid);
  items.forEach((it, i) => {
    const l = document.createElement('label');
    l.innerHTML = `<input type="checkbox" value="${i}"> `;
    l.append(it.title);
    $('#items').append(l);
  });
  $('#go').disabled = !items.length;
  status(items.length ? `共 ${items.length} 個教材節點` : '這門課沒有教材檔案');
}

async function download() {
  const picked = [...document.querySelectorAll('#items input:checked')].map((c) => items[c.value]);
  if (!picked.length) return status('請先勾選講義');
  // 交給背景執行，進度條與遮罩會顯示在 MOOCS 頁面上
  chrome.runtime.sendMessage({ type: 'download', tabId, cid: $('#course').value, folder: $('#course').selectedOptions[0].textContent, picked });
  await chrome.tabs.update(tabId, { active: true });
  window.close();
}

(async () => {
  const [tab] = await chrome.tabs.query({ url: 'https://moocs.cgu.edu.tw/*' });
  if (!tab) return status('請先開一個分頁登入 https://moocs.cgu.edu.tw');
  tabId = tab.id;
  try {
    const courses = await inPage(pageListCourses);
    if (!courses.length) return status('抓不到課程，請確認已登入');
    $('#course').innerHTML = '<option value="">— 選擇課程 —</option>';
    for (const c of courses) $('#course').append(new Option(c.name, c.id));
    status('');
  } catch (e) {
    status('讀取失敗：' + e.message);
  }
})();

$('#course').onchange = () => loadItems().catch((e) => status('讀取失敗：' + e.message));
$('#all').onchange = (e) => document.querySelectorAll('#items input').forEach((c) => (c.checked = e.target.checked));
$('#go').onclick = () => download().catch((e) => { status('下載失敗：' + e.message); $('#go').disabled = false; });
