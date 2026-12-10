// popup：選課程、勾講義；實際下載交給 background.js（popup 關掉也不會中斷）。page* 函式在 page.js。

const $ = (s) => document.querySelector(s);
const setStatus = (t) => ($('#status').textContent = t);

let tabId = null;
let isBusy = false;
let busyTabId = null;
let allCourses = []; // 完整課程清單（含 term / termSort）
let fileItems = []; // 只存可下載的 file 項目
let fileCheckboxes = []; // 對應 fileItems 的 checkbox DOM
let sectionControls = []; // { row, checkbox, fileIndices, title }
let lastClickedFileIdx = null;
let loadSeq = 0;
let downloadedSet = new Set(); // 這門課已下載過的講義 node

const UPDATE_API = 'https://api.github.com/repos/WeiChengTW/CGU_MOOCS_DOWNLOADER/releases/latest';
const UPDATE_CHECK_MS = 24 * 60 * 60 * 1000;

function isNewerVersion(latestTag, currentVer) {
  const parse = (v) => String(v || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const a = parse(latestTag);
  const b = parse(currentVer);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return false;
}

async function checkForUpdate(force = false) {
  const manifest = chrome.runtime.getManifest();
  const currentVer = manifest.version;
  const badge = $('#ver-badge');
  if (!force) badge.textContent = `v${currentVer}`;
  if (manifest.update_url) {
    badge.disabled = true;
    badge.title = '由瀏覽器商店自動更新';
    return;
  }
  if (force) {
    badge.disabled = true;
    badge.textContent = '檢查中…';
  }
  try {
    const { updateCheck } = await chrome.storage.local.get('updateCheck');
    let info = updateCheck;
    if (force || !info || !info.checkedAt || Date.now() - info.checkedAt >= UPDATE_CHECK_MS) {
      const resp = await fetch(UPDATE_API, { headers: { Accept: 'application/vnd.github+json' }, cache: 'no-store' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      if (!data?.tag_name || !data?.html_url) throw new Error('Invalid release response');
      info = { checkedAt: Date.now(), latestTag: data.tag_name, url: data.html_url };
      await chrome.storage.local.set({ updateCheck: info });
    }
    if (info?.latestTag && isNewerVersion(info.latestTag, currentVer)) {
      const btn = $('#btn-update');
      const tag = info.latestTag.startsWith('v') ? info.latestTag : `v${info.latestTag}`;
      btn.textContent = `↑ ${tag}`;
      btn.title = `有新版本 ${tag}，點擊前往下載`;
      btn.dataset.url = info.url;
      btn.classList.remove('hidden');
      badge.classList.add('hidden');
      return;
    }
    if (force) {
      badge.textContent = '已是最新';
      setTimeout(() => {
        badge.textContent = `v${currentVer}`;
        badge.disabled = false;
      }, 1800);
    }
  } catch {
    if (force) {
      badge.textContent = '檢查失敗';
      setTimeout(() => {
        badge.textContent = `v${currentVer}`;
        badge.disabled = false;
      }, 1800);
    }
  }
}

function renderCourseOptions(termKey, preferredCid = '') {
  const select = $('#course');
  const prevCid = preferredCid || select.value;
  const list = termKey === 'all' ? allCourses : allCourses.filter((c) => c.term === termKey);
  select.innerHTML = `<option value="">— 選擇課程 (${list.length}) —</option>`;
  for (const c of list) select.append(new Option(c.name, c.id));
  if (prevCid && list.some((c) => c.id === prevCid)) {
    select.value = prevCid;
    return true;
  }
  return false;
}

function setupTermFilter(courses, currentCid, lastCid) {
  allCourses = courses;
  const termMap = new Map();
  for (const c of courses) {
    const key = c.term || 'other';
    if (!termMap.has(key)) termMap.set(key, c.termSort ?? -1);
  }
  const sortedTerms = [...termMap.entries()].sort((a, b) => b[1] - a[1]);
  const numericTerms = sortedTerms.filter(([k]) => k !== 'other');
  const termSelect = $('#term');

  // 優先對準使用者目前在 MOOCS 正在看的課程（含對應學期），否則預設最新學期 + 上次選擇
  const currentCourse = currentCid ? courses.find((c) => c.id === currentCid) : null;
  const targetCid = currentCourse ? currentCourse.id : lastCid;

  if (sortedTerms.length >= 2 && numericTerms.length >= 1) {
    termSelect.innerHTML = '';
    for (const [k] of sortedTerms) {
      termSelect.append(new Option(k === 'other' ? '其他' : k, k));
    }
    termSelect.append(new Option('全部學期', 'all'));
    termSelect.value = currentCourse ? currentCourse.term : numericTerms[0][0];
    termSelect.classList.remove('hidden');
    return renderCourseOptions(termSelect.value, targetCid);
  }

  termSelect.classList.add('hidden');
  return renderCourseOptions('all', targetCid);
}

// 外觀設定：system 時交給 CSS 的 color-scheme: light dark
chrome.storage.local.get({ theme: SETTINGS_DEFAULTS.theme }).then(({ theme }) => {
  document.documentElement.style.colorScheme = theme === 'system' ? '' : theme;
});

// 在已登入的 moocs 分頁裡執行（沿用該頁 cookie）
async function inPage(func, ...args) {
  const [r] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  return r.result;
}

function setConnState(mode, label) {
  const dot = $('#conn-dot');
  dot.className = 'status-dot' + (mode === 'ready' ? ' ready' : mode === 'busy' ? ' busy' : '');
  $('#conn-label').textContent = label;
}

function showEmpty(title, desc, btnText = '前往長庚 MOOCS') {
  $('#empty-title').textContent = title;
  $('#empty-desc').textContent = desc;
  $('#btn-open-moocs').textContent = btnText;
  $('#empty-state').style.display = 'block';
  $('#main-ui').classList.add('hidden');
  setConnState('idle', '未就緒');
}

function showMain() {
  $('#empty-state').style.display = 'none';
  $('#main-ui').classList.remove('hidden');
}

function renderSkeleton() {
  const box = $('#items');
  box.innerHTML =
    '<div class="skeleton-wrap">' +
    '<div class="skeleton-line" style="width:62%"></div>' +
    '<div class="skeleton-line" style="width:94%"></div>' +
    '<div class="skeleton-line" style="width:86%"></div>' +
    '<div class="skeleton-line" style="width:91%"></div>' +
    '<div class="skeleton-line" style="width:74%"></div>' +
    '</div>';
}

function resetSelectionControls() {
  const allCb = $('#all');
  allCb.checked = false;
  allCb.indeterminate = false;
  allCb.disabled = true;
  $('#search').value = '';
  $('#search').disabled = true;
  $('#search-clear').style.display = 'none';
  $('#count-info').textContent = '按住 Shift 可連選';
  $('#select-new').classList.add('hidden');
  lastClickedFileIdx = null;
  updateDownloadButton(0);
}

function updateDownloadButton(checkedCount) {
  const btn = $('#go');
  if (isBusy) {
    btn.textContent = '背景下載進行中…';
    btn.disabled = true;
    return;
  }
  btn.textContent = checkedCount > 0 ? `下載勾選的講義 (${checkedCount})` : '下載勾選的講義';
  btn.disabled = checkedCount === 0;
}

function syncCheckStates() {
  let totalChecked = 0;
  let visibleTotal = 0;
  let visibleChecked = 0;

  for (let i = 0; i < fileCheckboxes.length; i++) {
    const cb = fileCheckboxes[i];
    const row = cb.closest('.item-row');
    row.classList.toggle('checked', cb.checked);
    if (cb.checked) totalChecked++;
    if (!row.classList.contains('hidden')) {
      visibleTotal++;
      if (cb.checked) visibleChecked++;
    }
  }

  for (const sec of sectionControls) {
    let secVisTotal = 0;
    let secVisChecked = 0;
    for (const idx of sec.fileIndices) {
      const cb = fileCheckboxes[idx];
      if (!cb.closest('.item-row').classList.contains('hidden')) {
        secVisTotal++;
        if (cb.checked) secVisChecked++;
      }
    }
    sec.checkbox.checked = secVisTotal > 0 && secVisChecked === secVisTotal;
    sec.checkbox.indeterminate = secVisChecked > 0 && secVisChecked < secVisTotal;
  }

  const allCb = $('#all');
  allCb.disabled = visibleTotal === 0 || isBusy;
  allCb.checked = visibleTotal > 0 && visibleChecked === visibleTotal;
  allCb.indeterminate = visibleChecked > 0 && visibleChecked < visibleTotal;

  if (fileItems.length) {
    $('#count-info').textContent =
      totalChecked > 0 ? `已選 ${totalChecked} / 共 ${fileItems.length} 份` : `共 ${fileItems.length} 份，按 Shift 可連選`;
  } else {
    $('#count-info').textContent = '按住 Shift 可連選';
  }
  updateDownloadButton(totalChecked);
}

function applyFilter() {
  const kw = $('#search').value.trim().toLowerCase();
  $('#search-clear').style.display = kw ? 'flex' : 'none';

  let visibleCount = 0;
  for (let i = 0; i < fileCheckboxes.length; i++) {
    const row = fileCheckboxes[i].closest('.item-row');
    const matchText = row.dataset.search || '';
    const match = !kw || matchText.includes(kw);
    row.classList.toggle('hidden', !match);
    if (match) visibleCount++;
  }

  for (const sec of sectionControls) {
    const hasVisible = sec.fileIndices.some((idx) => !fileCheckboxes[idx].closest('.item-row').classList.contains('hidden'));
    sec.row.classList.toggle('hidden', !hasVisible);
  }

  let emptyEl = $('#items .search-empty');
  if (fileItems.length > 0 && visibleCount === 0) {
    if (!emptyEl) {
      emptyEl = document.createElement('div');
      emptyEl.className = 'list-placeholder search-empty';
      emptyEl.textContent = '找不到符合關鍵字的教材';
      $('#items').append(emptyEl);
    }
    emptyEl.classList.remove('hidden');
  } else if (emptyEl) {
    emptyEl.classList.add('hidden');
  }

  syncCheckStates();
}

async function loadItems() {
  const cid = $('#course').value;
  const mySeq = ++loadSeq;

  fileItems = [];
  fileCheckboxes = [];
  sectionControls = [];
  resetSelectionControls();

  if (!cid) {
    $('#items').innerHTML = '<div class="list-placeholder">請先選擇課程以載入教材清單</div>';
    setStatus('');
    return;
  }

  chrome.storage.local.set({ lastCid: cid }).catch(() => {});
  renderSkeleton();
  setStatus('正在讀取教材清單…');

  const entries = await inPage(pageListItems, cid);
  if (mySeq !== loadSeq) return; // 使用者已切換其他課程，丟棄過期結果
  const { downloaded = {} } = await chrome.storage.local.get('downloaded');
  downloadedSet = new Set(downloaded[cid] || []);

  const box = $('#items');
  box.textContent = '';

  // 先建立每個 entry 的 fileIndex 映射，方便章節追蹤底下所有子孫檔案
  const entryFileIdx = new Array(entries.length).fill(-1);
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].type === 'file') {
      entryFileIdx[i] = fileItems.length;
      fileItems.push(entries[i]);
    }
  }

  if (!fileItems.length) {
    box.innerHTML = '<div class="list-placeholder">這門課沒有可下載的教材檔案</div>';
    setStatus('這門課沒有教材檔案');
    return;
  }

  // 記錄每個檔案所屬的祖先章節名稱（供搜尋章節名時一併比對）
  const fileAncestorText = new Array(fileItems.length).fill('');
  const sectionStack = [];

  const frag = document.createDocumentFragment();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    while (sectionStack.length && sectionStack[sectionStack.length - 1].depth >= e.depth) {
      sectionStack.pop();
    }

    if (e.type === 'section') {
      // 收集此章節底下所有子孫 fileIndex（直到下一個 depth <= e.depth 的節點）
      const childFiles = [];
      for (let j = i + 1; j < entries.length; j++) {
        if (entries[j].depth <= e.depth) break;
        if (entryFileIdx[j] !== -1) childFiles.push(entryFileIdx[j]);
      }

      const secRow = document.createElement('label');
      secRow.className = 'section-row';
      secRow.style.paddingLeft = `${8 + Math.min(e.depth, 3) * 14}px`;

      const secCb = document.createElement('input');
      secCb.type = 'checkbox';
      secCb.disabled = isBusy;
      secCb.onchange = () => {
        const checked = secCb.checked;
        for (const idx of childFiles) {
          const cb = fileCheckboxes[idx];
          if (!cb.closest('.item-row').classList.contains('hidden')) {
            cb.checked = checked;
          }
        }
        syncCheckStates();
      };

      const secTitle = document.createElement('span');
      secTitle.textContent = e.title;
      const secCount = document.createElement('span');
      secCount.className = 'sec-count';
      secCount.textContent = `${childFiles.length} 份`;

      secRow.append(secCb, secTitle, secCount);
      frag.append(secRow);

      sectionControls.push({ row: secRow, checkbox: secCb, fileIndices: childFiles, title: e.title });
      sectionStack.push({ depth: e.depth, title: e.title });
    } else {
      const fIdx = entryFileIdx[i];
      fileAncestorText[fIdx] = sectionStack.map((s) => s.title).join(' ');
      e.seq = fIdx + 1; // 課程內序號（檔名前綴用）
      e.section = sectionStack.at(-1)?.title || ''; // 所屬章節（章節資料夾用）

      const row = document.createElement('label');
      row.className = 'item-row';
      row.style.paddingLeft = `${8 + Math.min(e.depth, 4) * 14}px`;
      row.dataset.search = `${e.title} ${fileAncestorText[fIdx]}`.toLowerCase();

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = String(fIdx);
      cb.disabled = isBusy;
      cb.addEventListener('click', (ev) => {
        if (ev.shiftKey && lastClickedFileIdx != null && lastClickedFileIdx !== fIdx) {
          const visible = fileCheckboxes.filter((c) => !c.closest('.item-row').classList.contains('hidden'));
          const a = visible.indexOf(fileCheckboxes[lastClickedFileIdx]);
          const b = visible.indexOf(cb);
          if (a !== -1 && b !== -1) {
            const [start, end] = a < b ? [a, b] : [b, a];
            for (let k = start; k <= end; k++) visible[k].checked = cb.checked;
          }
        }
        lastClickedFileIdx = fIdx;
        syncCheckStates();
      });

      const titleSpan = document.createElement('span');
      titleSpan.className = 'item-title';
      titleSpan.textContent = e.title;

      row.append(cb, titleSpan);
      if (downloadedSet.has(e.node)) {
        const badge = document.createElement('span');
        badge.className = 'dl-badge';
        badge.textContent = '已下載';
        row.classList.add('downloaded');
        row.append(badge);
      }
      frag.append(row);
      fileCheckboxes.push(cb);
    }
  }

  box.append(frag);
  $('#select-new').classList.toggle('hidden', !fileItems.some((f) => downloadedSet.has(f.node)));
  $('#search').disabled = false;
  setStatus('');
  syncCheckStates();
}

async function download() {
  if (isBusy) return;
  const picked = fileCheckboxes.filter((c) => c.checked).map((c) => fileItems[Number(c.value)]);
  if (!picked.length) return setStatus('請先勾選講義');

  const btn = $('#go');
  btn.disabled = true;

  const res = await chrome.runtime.sendMessage({
    type: 'download',
    tabId,
    cid: $('#course').value,
    folder: $('#course').selectedOptions[0].textContent,
    picked,
  });

  if (!res?.started) {
    isBusy = true;
    $('#busy-banner').style.display = 'flex';
    $('#busy-msg').textContent = '目前已有下載任務進行中…';
    setConnState('busy', '下載中');
    syncCheckStates();
    return;
  }

  await chrome.tabs.update(tabId, { active: true });
  window.close();
}

// ---- 初始化 ----

checkForUpdate();

(async () => {
  const bgStatus = await chrome.runtime.sendMessage({ type: 'getStatus' }).catch(() => null);
  if (bgStatus?.running) {
    isBusy = true;
    busyTabId = bgStatus.tabId;
  }

  const moocsTabs = await chrome.tabs.query({ url: 'https://moocs.cgu.edu.tw/*' });
  const tab = moocsTabs.find((t) => t.active) || moocsTabs[0];
  if (!tab) {
    showEmpty(
      '尚未偵測到長庚 MOOCS 分頁',
      '請先開啟並登入長庚 MOOCS 網站，再重新點開此擴充功能。',
      '前往長庚 MOOCS'
    );
    return;
  }
  tabId = tab.id;

  if (isBusy) {
    showMain();
    setConnState('busy', '下載中');
    $('#busy-banner').style.display = 'flex';
    const phaseText = bgStatus.phase === 'resolving' ? '正在解析連結' : '正在下載';
    $('#busy-msg').textContent = bgStatus.folder
      ? `${phaseText}「${bgStatus.folder}」…`
      : `${phaseText}中，請稍候…`;
    $('#course').innerHTML = `<option value="">${bgStatus.folder || '背景下載進行中…'}</option>`;
    $('#course').disabled = true;
    $('#items').innerHTML = '<div class="list-placeholder">背景下載完成前會暫時鎖定清單，以免切換課程影響下載。</div>';
    updateDownloadButton(0);
    return;
  }

  showMain();
  setConnState('idle', '讀取中');
  try {
    const res = await inPage(pageListCourses);
    const courses = Array.isArray(res) ? res : res?.courses || [];
    const currentCid = Array.isArray(res) ? null : res?.currentCid || null;
    if (!courses.length) {
      showEmpty(
        '尚未登入長庚 MOOCS',
        '已偵測到 MOOCS 分頁，但抓不到課程清單，請先完成登入後再試。',
        '切回 MOOCS 分頁登入'
      );
      return;
    }

    setConnState('ready', '已連線');
    // 優先預選目前 MOOCS 分頁正在瀏覽的課程；若在首頁則預設最新學期 + 上次選擇
    const { lastCid } = await chrome.storage.local.get('lastCid').catch(() => ({}));
    if (setupTermFilter(courses, currentCid, lastCid)) {
      await loadItems();
    }
  } catch (e) {
    setConnState('idle', '讀取失敗');
    setStatus('讀取失敗：' + e.message);
  }
})();

// ---- 事件綁定 ----

$('#btn-open-moocs').onclick = async () => {
  if (tabId != null) {
    await chrome.tabs.update(tabId, { active: true });
  } else {
    await chrome.tabs.create({ url: 'https://moocs.cgu.edu.tw/' });
  }
  window.close();
};

$('#btn-focus-tab').onclick = async () => {
  const target = busyTabId ?? tabId;
  if (target != null) await chrome.tabs.update(target, { active: true });
  window.close();
};

$('#ver-badge').onclick = () => checkForUpdate(true);

$('#btn-update').onclick = async () => {
  const url = $('#btn-update').dataset.url;
  if (url) await chrome.tabs.create({ url });
  window.close();
};

$('#btn-settings').onclick = () => chrome.runtime.openOptionsPage();

$('#term').onchange = () => {
  renderCourseOptions($('#term').value);
  loadItems().catch((e) => setStatus('讀取失敗：' + e.message));
};

$('#course').onchange = () => loadItems().catch((e) => setStatus('讀取失敗：' + e.message));

$('#search').oninput = () => applyFilter();
$('#search-clear').onclick = () => {
  $('#search').value = '';
  $('#search').focus();
  applyFilter();
};

$('#all').onchange = (e) => {
  const checked = e.target.checked;
  for (const cb of fileCheckboxes) {
    if (!cb.closest('.item-row').classList.contains('hidden')) {
      cb.checked = checked;
    }
  }
  syncCheckStates();
};

$('#go').onclick = () =>
  download().catch((e) => {
    setStatus('下載失敗：' + e.message);
    syncCheckStates();
  });

// 只勾還沒下載過的（可見範圍內）
$('#select-new').onclick = () => {
  for (let i = 0; i < fileCheckboxes.length; i++) {
    const cb = fileCheckboxes[i];
    if (!cb.closest('.item-row').classList.contains('hidden')) cb.checked = !downloadedSet.has(fileItems[i].node);
  }
  syncCheckStates();
};
