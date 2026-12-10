// 下載流程放在背景執行：popup 一關掉也不會中斷。
importScripts('page.js');

const names = new Map(); // 正規化後的網址 → { filename, conflictAction }
const state = {
  running: false,
  cancelled: false,
  tabId: null,
  folder: '',
  phase: 'idle',
  activeIds: [],
  lastDownloadId: null,
};

// 在 Chrome 決定檔名時套用我們的檔名（只靠 download() 的 filename 參數會被其他擴充功能蓋掉）
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  const hit = names.get(item.url);
  if (!hit) return suggest(); // 不是本插件的下載，不動它
  names.delete(item.url);
  suggest(hit);
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === 'getStatus') {
    sendResponse({
      running: state.running,
      phase: state.phase,
      folder: state.folder,
      tabId: state.tabId,
    });
    return;
  }

  if (msg.type === 'download') {
    if (state.running) {
      sendResponse({ started: false, reason: 'running' });
      return;
    }
    sendResponse({ started: true });
    run(msg).finally(() => {
      state.running = false;
      state.cancelled = false;
      state.phase = 'idle';
      state.activeIds = [];
    });
    return;
  }

  if (msg.type === 'cancelDownload') {
    if (state.running && !state.cancelled) {
      state.cancelled = true;
      if (state.tabId != null) {
        chrome.scripting.executeScript({
          target: { tabId: state.tabId, allFrames: true },
          func: () => {
            try { window.__cguDlCancelled = true; } catch {}
            try { if (window.top) window.top.__cguDlCancelled = true; } catch {}
          },
        }).catch(() => {});
      }
      for (const id of state.activeIds) {
        chrome.downloads.cancel(id).catch(() => {});
      }
    }
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'openFolder') {
    if (state.lastDownloadId != null) {
      chrome.downloads.show(state.lastDownloadId);
    }
    sendResponse({ ok: state.lastDownloadId != null });
  }
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const safe = (s) => s.replace(/[\\/:*?"<>|\r\n\t]/g, '_').replace(/[. ]+$/, '').trim() || 'file';
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// 下載紀錄裡找「還存在」的同路徑檔案（副檔名不限，解析前還不知道）
async function findExisting(rel) {
  const filenameRegex = '[\\\\/]' + rel.split('/').map(reEsc).join('[\\\\/]') + '\\.\\w{2,5}$';
  const [hit] = await chrome.downloads.search({ filenameRegex, exists: true, state: 'complete', limit: 1 });
  return hit;
}

async function markDownloaded(cid, nodes) {
  if (!nodes.length) return;
  const { downloaded = {} } = await chrome.storage.local.get('downloaded');
  downloaded[cid] = [...new Set([...(downloaded[cid] || []), ...nodes])];
  await chrome.storage.local.set({ downloaded });
}

async function run({ tabId, cid, folder, picked }) {
  state.running = true;
  state.cancelled = false;
  state.tabId = tabId;
  state.folder = folder;
  state.phase = 'resolving';
  state.activeIds = [];
  state.lastDownloadId = null;

  const cfg = await chrome.storage.local.get(SETTINGS_DEFAULTS);
  // 每層都清理非法字元，並丟掉 . / .. 避免跳出「下載」資料夾
  const dir = [...cfg.downloadDir.split(/[\\/]/).filter((s) => s.trim() && !/^\.+$/.test(s.trim())), folder]
    .map(safe)
    .join('/');
  const shownDir = `下載/${dir}`;
  // 不含副檔名的相對路徑：[課程資料夾]/[章節]/[序號_]標題
  const relPath = (r) =>
    [
      dir,
      cfg.sectionFolders && r.section ? safe(r.section.slice(0, 80)) : '',
      (cfg.numberPrefix && r.seq ? String(r.seq).padStart(2, '0') + '_' : '') + safe(r.title || r.filename),
    ]
      .filter(Boolean)
      .join('/');
  const conflictAction = cfg.conflict === 'overwrite' ? 'overwrite' : 'uniquify';
  const warnText = '下載完成前請勿操作此頁面或切換課程';
  const overlay = (s) =>
    chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: pageOverlay, args: [{ ...s, theme: cfg.theme }] }).catch(() => {});

  try {
    // 「略過已存在」：解析前就先排除，連解析時間都省掉
    let todo = picked;
    const existed = [];
    if (cfg.conflict === 'skip') {
      todo = [];
      for (const p of picked) {
        const hit = await findExisting(relPath(p));
        if (hit) {
          existed.push(p);
          state.lastDownloadId ??= hit.id;
        } else {
          todo.push(p);
        }
      }
    }

    await overlay({
      phase: 'resolving',
      title: `正在解析連結 (0 / ${todo.length})`,
      sub: `準備讀取「${folder}」的教材連結…`,
      warning: warnText,
      value: 0,
    });

    const [{ result: resolveRes }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: pageResolve,
      args: [cid, todo],
    });

    if (state.cancelled || resolveRes?.cancelled) {
      await overlay({
        phase: 'cancelled',
        title: '已取消下載',
        sub: '解析階段已中止，尚未開始下載檔案。',
        value: 0,
        canOpenFolder: false,
      });
      return;
    }

    const resolved = resolveRes?.items || [];
    const ids = [];
    const idNodes = new Map(); // 下載 id → 講義 node
    const notes = existed.map((p) => ({ kind: 'skip', text: `${p.title}：檔案已存在` }));
    await markDownloaded(cid, existed.map((p) => p.node));
    state.phase = 'downloading';

    for (const r of resolved) {
      if (state.cancelled) break;
      if (r.skip) {
        notes.push({ kind: 'skip', text: `${r.title}：${r.skip}` });
        continue;
      }
      const ext = (r.filename || '').match(/\.\w{2,5}$/)?.[0] || '.pdf';
      const filename = relPath(r) + ext;
      const url = new URL(r.url).href; // 中文要先編碼，才會跟 Chrome 下載項目的 url 一致
      names.set(url, { filename, conflictAction });
      try {
        const id = await chrome.downloads.download({ url, filename, conflictAction });
        ids.push(id);
        idNodes.set(id, r.node);
        state.activeIds.push(id);
      } catch (err) {
        names.delete(url);
        notes.push({ kind: 'error', text: `${r.title}：${err?.message || '無法啟動下載'}` });
      }
    }

    // 輪詢進度（同時讓 service worker 保持存活）
    let items = [];
    while (ids.length) {
      if (state.cancelled) {
        for (const id of ids) chrome.downloads.cancel(id).catch(() => {});
      }
      items = (await Promise.all(ids.map((id) => chrome.downloads.search({ id })))).flat();
      const done = items.filter((i) => i.state !== 'in_progress').length;
      const total = items.reduce((a, i) => a + Math.max(i.totalBytes, 0), 0);
      const got = items.reduce((a, i) => a + i.bytesReceived, 0);
      const mb = (n) => (n / 1048576).toFixed(1);

      if (!state.cancelled) {
        await overlay({
          phase: 'downloading',
          title: `下載中 ${done} / ${ids.length}`,
          sub: total ? `${mb(got)} / ${mb(total)} MB，儲存至 ${shownDir}` : `已處理 ${done} / ${ids.length} 個檔案`,
          warning: warnText,
          value: total ? got / total : done / ids.length,
        });
      }

      if (done === ids.length) break;
      await sleep(500);
    }

    const okItems = items.filter((i) => i.state === 'complete');
    const failedItems = items.filter((i) => i.state === 'interrupted' && i.error !== 'USER_CANCELED');
    if (okItems.length) state.lastDownloadId = okItems[0].id;
    await markDownloaded(cid, okItems.map((i) => idNodes.get(i.id)));

    for (const i of failedItems) {
      const shortName = (i.filename || i.url || '').split(/[\\/]/).pop();
      notes.push({ kind: 'error', text: `${shortName}：${i.error}` });
    }

    if (state.cancelled) {
      if (okItems.length) {
        notes.unshift({ kind: 'ok', text: `取消前已有 ${okItems.length} 個檔案完成下載` });
      }
      await overlay({
        phase: 'cancelled',
        title: '已取消下載',
        sub: okItems.length ? `已完成檔案位於「${shownDir}」` : '所有下載任務已中止',
        value: ids.length ? okItems.length / ids.length : 0,
        notes,
        canOpenFolder: okItems.length > 0,
      });
      return;
    }

    if (okItems.length && !notes.length) {
      notes.push({ kind: 'ok', text: `全部 ${okItems.length} 個檔案已成功下載` });
    } else if (okItems.length && notes.length) {
      notes.unshift({ kind: 'ok', text: `${okItems.length} 個檔案已成功下載` });
    }

    await overlay({
      phase: okItems.length || !failedItems.length ? 'done' : 'error',
      title: okItems.length
        ? `完成：${okItems.length} 個檔案已下載`
        : failedItems.length
          ? '下載失敗'
          : existed.length
            ? `${existed.length} 個檔案已存在，已略過`
            : '沒有可下載的檔案',
      sub: `存放在「${shownDir}」`,
      value: 1,
      notes,
      canOpenFolder: state.lastDownloadId != null,
    });
  } catch (e) {
    await overlay({
      phase: 'error',
      title: '下載失敗',
      sub: '執行過程發生錯誤',
      value: 0,
      notes: [{ kind: 'error', text: String(e.message || e) }],
      canOpenFolder: state.lastDownloadId != null,
    });
  }
}
