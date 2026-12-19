// 流程（從網站實際抓包得來）：
// 課程清單  /learn/mycourse/index.php 裡的 chgCourse(id, 1, 1)
// 進入課程  POST /learn/goto_course.php  （切換 session 的「目前課程」）
// 教材樹    GET  /learn/path/SCORM_loadCA.php （SCORM manifest XML）
// 開啟節點  POST /learn/path/SCORM_fetchResource.php，結果有兩種：
//   1. 沒下載鈕：回傳 location.replace("viewPDF.php?id=檔名") → viewPDF 頁內有 getPDF.php?id=..&ticket=..
//   2. 有下載鈕：轉址到 download_preview.php?path=X → 真檔在 download.php?path=X
// 注意 getPDF 依賴 session 的目前課程，所以下載期間別在網站上切換課程。
//
// popup.js 與 background.js 共用。page* 函式會被注入到網頁內執行，必須自給自足。

// 設定預設值（options / background 共用）
const SETTINGS_DEFAULTS = {
  downloadDir: 'CGU_MOOCS',
  numberPrefix: true, // 檔名加課程內序號，資料夾排序 = 上課順序
  sectionFolders: false, // 依章節建子資料夾
  conflict: 'uniquify', // 同名檔案：uniquify 重新命名 / overwrite 覆蓋 / skip 略過已存在
  theme: 'system', // 外觀：system 跟隨系統 / light / dark
};

async function pageListCourses() {
  const t = await (await fetch('/learn/mycourse/index.php')).text();
  const d = new DOMParser().parseFromString(t, 'text/html');

  const parseTerm = (text) => {
    if (!text) return null;
    // 例如 115-1、114-2、114_2、114/2
    let m = text.match(/(?:^|[^\d])(1\d{2}|\d{2})\s*[-_/]\s*([123])(?:[^\d]|$)/);
    if (m) return { key: `${m[1]}-${m[2]}`, sort: Number(m[1]) * 10 + Number(m[2]) };
    // 例如 114學年度第2學期、114學年上學期
    m = text.match(/(1\d{2}|\d{2})\s*學年度?\s*第?\s*([123上下暑])/);
    if (m) {
      const sem = { '1': 1, '上': 1, '2': 2, '下': 2, '3': 3, '暑': 3 }[m[2]] || 0;
      if (sem) return { key: `${m[1]}-${sem}`, sort: Number(m[1]) * 10 + sem };
    }
    // 例如 1142深度學習、1131_微積分
    m = text.match(/(?:^|[\s[({（【])(1\d{2})([123])(?:$|[^\d])/);
    if (m) return { key: `${m[1]}-${m[2]}`, sort: Number(m[1]) * 10 + Number(m[2]) };
    return null;
  };

  // 1. 先從 /learn/mycourse/index.php 抓取課程（注意此頁有分頁，且助教／教師身分可能是 parent.chgCourse(id, 1, 2) 等寫法）
  const isBetterName = (next, prev) => {
    if (!next) return false;
    if (!prev) return true;
    const nextIsDigits = /^\d+$/.test(next);
    const prevIsDigits = /^\d+$/.test(prev);
    if (nextIsDigits !== prevIsDigits) return !nextIsDigits;
    return next.length > prev.length;
  };

  const baseMap = new Map();
  for (const el of d.querySelectorAll('[onclick], a[href*="chgCourse"]')) {
    const raw = `${el.getAttribute('onclick') || ''} ${el.getAttribute('href') || ''}`;
    const m = raw.match(/chgCourse\(\s*['"]?(\d{5,})['"]?\s*(?:,|\))/);
    if (!m) continue;
    const id = m[1];
    if (id === '10000000') continue; // 略過 WMPro 根節點／系統項目
    const name = (el.textContent || '').trim();
    const rowText = el.closest('tr')?.textContent || '';
    const prev = baseMap.get(id);
    if (!prev) {
      baseMap.set(id, { id, name, rowText });
    } else {
      if (isBetterName(name, prev.name)) prev.name = name;
      if (!prev.rowText.trim() && rowText.trim()) prev.rowText = rowText;
    }
  }
  const baseCourses = [...baseMap.values()];
  const baseIds = new Set(baseMap.keys());
  const merged = new Map();

  // 2. 掃描同源 frames 與 /learn/sysbar.php 的完整課程 <select>（WMPro 頂部課程選單包含全部歷年課程）
  const docs = [d];
  const collectFrames = (w) => {
    try {
      if (w?.document) docs.push(w.document);
      for (let i = 0; i < (w?.frames?.length || 0); i++) collectFrames(w.frames[i]);
    } catch {}
  };
  collectFrames(window.top || window);

  let currentCid = null;

  const extractFromSelect = (doc, isLiveFrame) => {
    let best = null;
    for (const sel of doc.querySelectorAll('select')) {
      const opts = [...sel.options]
        .map((o) => ({ id: (o.value || '').trim(), name: (o.textContent || '').trim() }))
        .filter((o) => /^\d{5,}$/.test(o.id) && o.id !== '10000000' && o.name);
      if (!opts.length) continue;
      const hits = opts.filter((o) => baseIds.has(o.id)).length;
      const looksLikeCourseSel = /course|chgCourse|selCourse/i.test(
        `${sel.id || ''} ${sel.name || ''} ${sel.getAttribute('onchange') || ''}`
      );
      const matched =
        baseIds.size > 0
          ? (hits >= Math.min(2, baseIds.size) && hits > 0) || (hits > 0 && looksLikeCourseSel)
          : looksLikeCourseSel;
      if (!matched) continue;
      if (!best || hits > best.hits || (hits === best.hits && opts.length > best.opts.length)) {
        const val = (sel.value || '').trim();
        const liveCid = isLiveFrame && /^\d{5,}$/.test(val) && val !== '10000000' ? val : null;
        best = { opts, hits, liveCid };
      }
    }
    if (best) {
      if (best.liveCid) currentCid = best.liveCid;
      return best.opts;
    }
    return null;
  };

  let fullOpts = null;
  for (let i = 0; i < docs.length; i++) {
    // docs[0] 是 fetch 下來的 mycourse/index.php，docs[1..] 才是頁面上即時的 frames
    const found = extractFromSelect(docs[i], i > 0);
    if (found && found.length > (fullOpts?.length || 0)) {
      fullOpts = found;
    }
  }

  // 若目前頁面 frames 找不到（例如停在非標準頁），再嘗試抓 WMPro 頂部選單頁
  if (!fullOpts || fullOpts.length <= baseCourses.length) {
    for (const path of ['/learn/sysbar.php', '/learn/my_sysbar.php', '/teach/sysbar.php']) {
      try {
        const resp = await fetch(path);
        if (!resp.ok) continue;
        const sdoc = new DOMParser().parseFromString(await resp.text(), 'text/html');
        const found = extractFromSelect(sdoc, false);
        if (found && found.length > (fullOpts?.length || 0)) {
          fullOpts = found;
          break;
        }
      } catch {}
    }
  }

  // 合併（以完整選單順序優先，並保留 mycourse/index.php 任何額外項目）
  for (const c of fullOpts || []) {
    if (!merged.has(c.id)) merged.set(c.id, { id: c.id, name: c.name, rowText: '' });
  }
  for (const c of baseCourses) {
    if (!merged.has(c.id)) merged.set(c.id, { ...c, name: c.name || `課程 ${c.id}` });
  }

  const courses = [...merged.values()].map((c) => {
    const term = parseTerm(c.name) || parseTerm(c.rowText);
    return {
      id: c.id,
      name: c.name,
      term: term ? term.key : 'other',
      termSort: term ? term.sort : -1,
    };
  });

  return { courses, currentCid };
}

async function pageListItems(cid) {
  await fetch('/learn/goto_course.php', {
    method: 'POST',
    body: `<manifest><ticket/><course_id>${cid}</course_id><env/></manifest>`,
  });
  const t = await (await fetch('/learn/path/SCORM_loadCA.php')).text();
  const d = new DOMParser().parseFromString(t, 'text/xml');
  // 標題常被重複編碼成 &#x6df1;… 這種字面字串
  const dec = (s) => s.replace(/&amp;/g, '&').replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
  const cleanTitle = (el) => {
    const titleEl = [...el.children].find((c) => c.tagName.toLowerCase() === 'title') || el.getElementsByTagName('title')[0];
    return dec(dec(titleEl?.textContent || '')).split('\t')[0].replace(/\s+/g, ' ').trim();
  };

  const resMap = new Map();
  for (const r of d.getElementsByTagName('resource')) {
    const id = r.getAttribute('identifier');
    if (id) resMap.set(id, r);
  }

  let secSeq = 0;
  const walk = (parent, depth, sectionId) => {
    const out = [];
    const childItems = [...parent.children].filter((c) => c.tagName.toLowerCase() === 'item');
    for (const it of childItems) {
      const title = cleanTitle(it);
      const ref = it.getAttribute('identifierref');
      const r = ref ? resMap.get(ref) : null;
      if (r) {
        out.push({
          type: 'file',
          node: it.getAttribute('identifier'),
          title: title || '未命名教材',
          href: (r.getAttribute('xml:base') || ' ') + '@' + r.getAttribute('href'),
          depth,
          sectionId,
        });
        // 若檔案節點本身底下仍有子教材，一併遞迴
        const nested = walk(it, depth + 1, sectionId);
        if (nested.length) out.push(...nested);
      } else {
        const mySecId = `sec_${++secSeq}`;
        const sub = walk(it, depth + 1, mySecId);
        // 僅在子孫包含至少一個可下載檔案時，才保留章節標題
        if (sub.some((x) => x.type === 'file')) {
          out.push({ type: 'section', id: mySecId, title: title || '未命名章節', depth });
          out.push(...sub);
        }
      }
    }
    return out;
  };

  const orgs = [...d.getElementsByTagName('organization')];
  let tree = [];
  for (const org of orgs) tree.push(...walk(org, 0, null));

  // Fallback：若 XML 沒有標準 <organization> 結構，退回平鋪模式
  if (!tree.some((x) => x.type === 'file')) {
    tree = [...d.getElementsByTagName('item')]
      .map((it) => {
        const r = resMap.get(it.getAttribute('identifierref'));
        if (!r) return null;
        return {
          type: 'file',
          node: it.getAttribute('identifier'),
          title: cleanTitle(it) || '未命名教材',
          href: (r.getAttribute('xml:base') || ' ') + '@' + r.getAttribute('href'),
          depth: 0,
          sectionId: null,
        };
      })
      .filter(Boolean);
  }
  return tree;
}

async function pageResolve(cid, list) {
  try { window.__cguDlCancelled = false; } catch {}
  try { if (window.top) window.top.__cguDlCancelled = false; } catch {}

  const isCancelled = () => {
    try { if (window.__cguDlCancelled) return true; } catch {}
    try { if (window.top && window.top.__cguDlCancelled) return true; } catch {}
    return false;
  };

  // 解析期間直接更新所有同源 frame 上的 overlay 進度，避免畫面卡在靜態文字
  const updateProgress = (current, total, itemTitle) => {
    const ratio = total ? current / total : 0;
    const pct = `${Math.round(ratio * 100)}%`;
    const patchWin = (w) => {
      try {
        const o = w.document.getElementById('cgu-dl-overlay');
        if (o) {
          const tEl = o.querySelector('.cgu-dl-title');
          const sEl = o.querySelector('.cgu-dl-sub');
          const bEl = o.querySelector('.cgu-dl-bar');
          const pEl = o.querySelector('.cgu-dl-pct');
          if (tEl) tEl.textContent = `正在解析連結 (${current} / ${total})`;
          if (sEl) sEl.textContent = itemTitle || '';
          if (bEl) {
            bEl.classList.remove('cgu-dl-indet');
            bEl.style.width = pct;
          }
          if (pEl) pEl.textContent = pct;
        }
      } catch {}
      try {
        for (let i = 0; i < w.frames.length; i++) patchWin(w.frames[i]);
      } catch {}
    };
    patchWin(window.top || window);
  };

  await fetch('/learn/goto_course.php', {
    method: 'POST',
    body: `<manifest><ticket/><course_id>${cid}</course_id><env/></manifest>`,
  });
  const p = await (await fetch('/learn/path/pathtree.php')).text();
  const courseMatch = p.match(/name="course_id"\s+value="([^"]*)"/);
  const keyMatch = p.match(/name="read_key"\s+value="([^"]*)"/);
  if (!courseMatch || !keyMatch) throw new Error('無法取得課程驗證參數，請確認 MOOCS 登入狀態');
  const course_id = courseMatch[1];
  const read_key = keyMatch[1];

  const out = [];
  for (let i = 0; i < list.length; i++) {
    if (isCancelled()) return { cancelled: true, items: out };
    const it = list[i];
    updateProgress(i + 1, list.length, it.title);
    try {
      const resp = await fetch('/learn/path/SCORM_fetchResource.php', {
        method: 'POST',
        body: new URLSearchParams({ is_player: 'false', href: it.href, is_download: '', course_id, read_key, now_node_id: it.node }),
      });
      const body = await resp.text();
      const u = new URL(resp.url);
      if (u.pathname.endsWith('download_preview.php')) {
        // 有下載鈕：檔名寫在預覽頁，例如 "AI_1Intro.ppt ( 1.47 MB )"
        const path = u.searchParams.get('path');
        const label = new DOMParser().parseFromString(body, 'text/html').querySelector('form div')?.textContent || '';
        out.push({ ...it, url: location.origin + '/learn/path/download.php?path=' + encodeURIComponent(path), filename: label.replace(/\s*\([^()]*\)\s*$/, '').trim() });
        continue;
      }
      const m = body.match(/location\.replace\("viewPDF\.php\?id=([^"]+)"\)/); // 第一個才是實際執行的
      if (m) {
        // 沒下載鈕：viewPDF 頁內含 getPDF 網址（帶 ticket）
        const v = await (await fetch('/learn/path/viewPDF.php?id=' + m[1])).text();
        const g = v.match(/getPDF\.php\?[^'"]+/);
        out.push(g ? { ...it, url: location.origin + '/learn/path/' + g[0], filename: decodeURIComponent(m[1]) } : { ...it, skip: '找不到 getPDF' });
        continue;
      }
      if (u.pathname.startsWith('/base/') && !/\.html?$/i.test(u.pathname)) {
        out.push({ ...it, url: resp.url, filename: decodeURIComponent(u.pathname.split('/').pop()) });
        continue;
      }
      out.push({ ...it, skip: '非檔案節點（網頁/影片）' });
    } catch (err) {
      out.push({ ...it, skip: `解析失敗（${err?.message || '網路錯誤'}）` });
    }
  }
  return { cancelled: isCancelled(), items: out };
}

// 在 MOOCS 頁面（含每個 frame）蓋一層毛玻璃遮罩 + 自訂進度條；s 為 null 時移除。
// 課程頁是 frameset，所以要 allFrames 注入，每個 frame 各自蓋一層。
function pageOverlay(s) {
  if (document.body?.tagName === 'FRAMESET') return; // frameset 本身不放，交給裡面各 frame
  let o = document.getElementById('cgu-dl-overlay');
  if (!s) {
    o?.remove();
    document.getElementById('cgu-dl-style')?.remove();
    return;
  }

  if (!document.getElementById('cgu-dl-style')) {
    const st = document.createElement('style');
    st.id = 'cgu-dl-style';
    st.textContent = `
      @keyframes cgu-dl-indet {
        0% { transform: translateX(-100%); }
        100% { transform: translateX(300%); }
      }
      #cgu-dl-overlay {
        color-scheme: light dark;
        --cgu-bg: light-dark(#faf8fc, #1c1629);
        --cgu-fg: light-dark(#1e1533, #f4f0fa);
        --cgu-sub: light-dark(#655b7a, #a59bb8);
        --cgu-border: light-dark(#e2daf0, #352b4d);
        --cgu-track: light-dark(#ebe4f5, #2b2240);
        --cgu-accent: light-dark(#e39800, #f39800);
        --cgu-accent-hover: light-dark(#c98600, #ffa91c);
        --cgu-accent-fg: light-dark(#1e1533, #1a1228);
        --cgu-danger-bg: light-dark(#fef2f2, rgba(239, 68, 68, 0.14));
        --cgu-danger-fg: light-dark(#dc2626, #f87171);
        --cgu-danger-border: light-dark(#fecaca, rgba(239, 68, 68, 0.35));
        --cgu-warn-bg: light-dark(#fef6e4, rgba(243, 152, 0, 0.12));
        --cgu-warn-fg: light-dark(#6b4400, #ffd07a);
        --cgu-notes-bg: light-dark(#ffffff, #14101d);
        --cgu-ok: light-dark(#2e8b57, #5cd690);
        --cgu-skip: light-dark(#b45309, #ffd07a);
        --cgu-err: light-dark(#dc2626, #f87171);
        --cgu-sec-bg: light-dark(#f0ebf8, #2b2240);
        --cgu-sec-fg: light-dark(#1e1533, #f4f0fa);
        --cgu-sec-hover: light-dark(#e5dcf5, #382c52);
      }
      #cgu-dl-overlay {
        position: fixed;
        inset: 0;
        z-index: 2147483647;
        background: rgba(22, 27, 37, 0.5);
        backdrop-filter: blur(4px);
        -webkit-backdrop-filter: blur(4px);
        display: flex;
        align-items: center;
        justify-content: center;
        font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
        box-sizing: border-box;
      }
      #cgu-dl-overlay * { box-sizing: border-box; }
      #cgu-dl-overlay .cgu-dl-box {
        background: var(--cgu-bg);
        color: var(--cgu-fg);
        border: 1px solid var(--cgu-border);
        border-radius: 14px;
        padding: 20px 22px;
        width: min(420px, 92vw);
        box-shadow: 0 20px 45px rgba(0, 0, 0, 0.28);
        text-align: left;
      }
      #cgu-dl-overlay .cgu-dl-head {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 12px;
      }
      #cgu-dl-overlay .cgu-dl-title {
        font-size: 15px;
        font-weight: 700;
        color: var(--cgu-fg);
        margin: 0;
      }
      #cgu-dl-overlay .cgu-dl-pct {
        font-size: 13px;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
        color: var(--cgu-accent);
        flex-shrink: 0;
      }
      #cgu-dl-overlay .cgu-dl-sub {
        margin-top: 4px;
        font-size: 12.5px;
        color: var(--cgu-sub);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #cgu-dl-overlay .cgu-dl-track {
        margin: 12px 0 10px;
        height: 8px;
        width: 100%;
        border-radius: 999px;
        background: var(--cgu-track);
        overflow: hidden;
      }
      #cgu-dl-overlay .cgu-dl-bar {
        height: 100%;
        width: 0%;
        border-radius: 999px;
        background: linear-gradient(90deg, #6b3fa0, #f39800);
        transition: width 0.22s ease;
      }
      #cgu-dl-overlay .cgu-dl-bar.cgu-dl-indet {
        width: 35% !important;
        transition: none;
        animation: cgu-dl-indet 1.2s ease-in-out infinite;
      }
      #cgu-dl-overlay .cgu-dl-bar.cgu-dl-bar-err {
        background: #ef4444;
      }
      #cgu-dl-overlay .cgu-dl-bar.cgu-dl-bar-ok {
        background: var(--cgu-ok);
      }
      #cgu-dl-overlay .cgu-dl-warn {
        font-size: 12px;
        color: var(--cgu-warn-fg);
        background: var(--cgu-warn-bg);
        border-radius: 8px;
        padding: 7px 10px;
        margin-top: 8px;
      }
      #cgu-dl-overlay .cgu-dl-notes {
        margin-top: 10px;
        max-height: 180px;
        overflow-y: auto;
        background: var(--cgu-notes-bg);
        border: 1px solid var(--cgu-border);
        border-radius: 8px;
        padding: 8px 10px;
        font-size: 12px;
        display: flex;
        flex-direction: column;
        gap: 5px;
      }
      #cgu-dl-overlay .cgu-dl-note-row {
        display: flex;
        align-items: flex-start;
        gap: 6px;
        line-height: 1.45;
        word-break: break-word;
      }
      #cgu-dl-overlay .cgu-dl-badge {
        flex-shrink: 0;
        font-size: 11px;
        font-weight: 600;
        padding: 1px 6px;
        border-radius: 999px;
      }
      #cgu-dl-overlay .cgu-dl-note-ok .cgu-dl-badge { color: var(--cgu-ok); background: rgba(22, 163, 74, 0.14); }
      #cgu-dl-overlay .cgu-dl-note-skip .cgu-dl-badge { color: var(--cgu-skip); background: rgba(245, 158, 11, 0.16); }
      #cgu-dl-overlay .cgu-dl-note-error .cgu-dl-badge { color: var(--cgu-err); background: rgba(239, 68, 68, 0.14); }
      #cgu-dl-overlay .cgu-dl-actions {
        margin-top: 14px;
        display: flex;
        justify-content: flex-end;
        gap: 8px;
      }
      #cgu-dl-overlay button {
        border: none;
        border-radius: 8px;
        padding: 7px 14px;
        font: 600 12.5px system-ui, sans-serif;
        cursor: pointer;
        transition: background 0.15s ease, opacity 0.15s ease;
      }
      #cgu-dl-overlay button:disabled { opacity: 0.55; cursor: not-allowed; }
      #cgu-dl-overlay .cgu-btn-primary {
        background: var(--cgu-accent);
        color: var(--cgu-accent-fg);
      }
      #cgu-dl-overlay .cgu-btn-primary:hover:not(:disabled) { background: var(--cgu-accent-hover); }
      #cgu-dl-overlay .cgu-btn-secondary {
        background: var(--cgu-sec-bg);
        color: var(--cgu-sec-fg);
      }
      #cgu-dl-overlay .cgu-btn-secondary:hover:not(:disabled) { background: var(--cgu-sec-hover); }
      #cgu-dl-overlay .cgu-btn-danger {
        background: var(--cgu-danger-bg);
        color: var(--cgu-danger-fg);
        border: 1px solid var(--cgu-danger-border);
      }
      #cgu-dl-overlay .cgu-btn-danger:hover:not(:disabled) { opacity: 0.85; }
    `;
    (document.head || document.documentElement).append(st);
  }

  if (!o) {
    o = document.createElement('div');
    o.id = 'cgu-dl-overlay';
    // 進度框只放在面積最大的 frame，其他 frame 只蓋模糊遮罩（不然矮的 header frame 會多一個被切掉的框）
    let biggest = window;
    let maxArea = 0;
    const walk = (w) => {
      try {
        if (w.document.body?.tagName !== 'FRAMESET' && w.innerWidth * w.innerHeight > maxArea) {
          maxArea = w.innerWidth * w.innerHeight;
          biggest = w;
        }
        for (let i = 0; i < w.frames.length; i++) walk(w.frames[i]);
      } catch {}
    };
    walk(top);
    if (biggest === window) {
      const box = document.createElement('div');
      box.className = 'cgu-dl-box';

      const head = document.createElement('div');
      head.className = 'cgu-dl-head';
      const title = document.createElement('div');
      title.className = 'cgu-dl-title';
      const pct = document.createElement('div');
      pct.className = 'cgu-dl-pct';
      head.append(title, pct);

      const sub = document.createElement('div');
      sub.className = 'cgu-dl-sub';

      const track = document.createElement('div');
      track.className = 'cgu-dl-track';
      const bar = document.createElement('div');
      bar.className = 'cgu-dl-bar';
      track.append(bar);

      const warn = document.createElement('div');
      warn.className = 'cgu-dl-warn';
      warn.style.display = 'none';

      const notes = document.createElement('div');
      notes.className = 'cgu-dl-notes';
      notes.style.display = 'none';

      const actions = document.createElement('div');
      actions.className = 'cgu-dl-actions';

      const btnCancel = document.createElement('button');
      btnCancel.className = 'cgu-btn-danger cgu-dl-cancel';
      btnCancel.textContent = '取消下載';
      btnCancel.onclick = () => {
        btnCancel.disabled = true;
        btnCancel.textContent = '正在取消…';
        try { chrome.runtime.sendMessage({ type: 'cancelDownload' }); } catch {}
      };

      const btnFolder = document.createElement('button');
      btnFolder.className = 'cgu-btn-primary cgu-dl-folder';
      btnFolder.textContent = '開啟下載資料夾';
      btnFolder.onclick = () => {
        try { chrome.runtime.sendMessage({ type: 'openFolder' }); } catch {}
      };

      const btnClose = document.createElement('button');
      btnClose.className = 'cgu-btn-secondary cgu-dl-close';
      btnClose.textContent = '關閉';
      btnClose.onclick = () => {
        const rm = (w) => {
          try {
            w.document.getElementById('cgu-dl-overlay')?.remove();
            w.document.getElementById('cgu-dl-style')?.remove();
          } catch {}
          for (let i = 0; i < w.frames.length; i++) rm(w.frames[i]);
        };
        rm(top);
      };

      actions.append(btnCancel, btnFolder, btnClose);
      box.append(head, sub, track, warn, notes, actions);
      o.append(box);
    }
    (document.body?.tagName === 'BODY' ? document.body : document.documentElement).append(o);
  }

  o.style.colorScheme = s.theme && s.theme !== 'system' ? s.theme : '';
  const titleEl = o.querySelector('.cgu-dl-title');
  if (!titleEl) return;

  titleEl.textContent = s.title || '';
  const subEl = o.querySelector('.cgu-dl-sub');
  subEl.textContent = s.sub || '';
  subEl.style.display = s.sub ? '' : 'none';

  const barEl = o.querySelector('.cgu-dl-bar');
  const pctEl = o.querySelector('.cgu-dl-pct');
  barEl.classList.remove('cgu-dl-indet', 'cgu-dl-bar-err', 'cgu-dl-bar-ok');
  if (s.value == null) {
    barEl.classList.add('cgu-dl-indet');
    pctEl.textContent = '';
  } else {
    const v = Math.max(0, Math.min(1, s.value));
    const pctText = `${Math.round(v * 100)}%`;
    barEl.style.width = pctText;
    pctEl.textContent = pctText;
    if (s.phase === 'error') barEl.classList.add('cgu-dl-bar-err');
    else if (s.phase === 'done') barEl.classList.add('cgu-dl-bar-ok');
  }

  const warnEl = o.querySelector('.cgu-dl-warn');
  if (s.warning) {
    warnEl.textContent = s.warning;
    warnEl.style.display = '';
  } else {
    warnEl.style.display = 'none';
  }

  const notesEl = o.querySelector('.cgu-dl-notes');
  if (Array.isArray(s.notes) && s.notes.length) {
    notesEl.textContent = '';
    const labels = { ok: '完成', skip: '略過', error: '失敗' };
    for (const n of s.notes) {
      const row = document.createElement('div');
      row.className = `cgu-dl-note-row cgu-dl-note-${n.kind || 'skip'}`;
      const badge = document.createElement('span');
      badge.className = 'cgu-dl-badge';
      badge.textContent = labels[n.kind] || '提示';
      const txt = document.createElement('span');
      txt.textContent = n.text;
      row.append(badge, txt);
      notesEl.append(row);
    }
    notesEl.style.display = '';
  } else {
    notesEl.style.display = 'none';
  }

  const isRunning = s.phase === 'resolving' || s.phase === 'downloading';
  const btnCancel = o.querySelector('.cgu-dl-cancel');
  const btnFolder = o.querySelector('.cgu-dl-folder');
  const btnClose = o.querySelector('.cgu-dl-close');

  btnCancel.style.display = isRunning ? '' : 'none';
  if (isRunning && !s.cancelling) {
    btnCancel.disabled = false;
    btnCancel.textContent = '取消下載';
  }
  btnFolder.style.display = !isRunning && s.canOpenFolder ? '' : 'none';
  btnClose.style.display = !isRunning ? '' : 'none';
}
