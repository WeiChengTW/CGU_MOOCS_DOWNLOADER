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

async function pageListCourses() {
  const t = await (await fetch('/learn/mycourse/index.php')).text();
  const d = new DOMParser().parseFromString(t, 'text/html');
  return [...d.querySelectorAll('a[onclick]')]
    .map((a) => {
      const m = a.getAttribute('onclick').match(/chgCourse\((\d+),\s*1,\s*1\)/);
      return m && { id: m[1], name: a.textContent.trim() };
    })
    .filter(Boolean);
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
  return [...d.getElementsByTagName('item')]
    .map((it) => {
      const r = d.querySelector(`resource[identifier="${it.getAttribute('identifierref')}"]`);
      if (!r) return null; // 只有標題、沒掛檔案的節點
      const title = dec(dec(it.getElementsByTagName('title')[0]?.textContent || ''))
        .split('\t')[0].replace(/\s+/g, ' ').trim();
      return { node: it.getAttribute('identifier'), title, href: (r.getAttribute('xml:base') || ' ') + '@' + r.getAttribute('href') };
    })
    .filter(Boolean);
}

async function pageResolve(cid, list) {
  await fetch('/learn/goto_course.php', {
    method: 'POST',
    body: `<manifest><ticket/><course_id>${cid}</course_id><env/></manifest>`,
  });
  const p = await (await fetch('/learn/path/pathtree.php')).text();
  const course_id = p.match(/name="course_id"\s+value="([^"]*)"/)[1];
  const read_key = p.match(/name="read_key"\s+value="([^"]*)"/)[1];
  const out = [];
  for (const it of list) {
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
  }
  return out;
}


// 在 MOOCS 頁面（含每個 frame）蓋一層遮罩 + 進度條；s 為 null 時移除。
// 課程頁是 frameset，所以要 allFrames 注入，每個 frame 各自蓋一層。
function pageOverlay(s) {
  if (document.body?.tagName === 'FRAMESET') return; // frameset 本身不放，交給裡面各 frame
  let o = document.getElementById('cgu-dl-overlay');
  if (!s) return o?.remove();
  if (!o) {
    o = document.createElement('div');
    o.id = 'cgu-dl-overlay';
    o.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;font:14px system-ui,sans-serif';
    const box = document.createElement('div');
    box.style.cssText = 'background:#fff;color:#222;padding:18px 22px;border-radius:8px;width:min(380px,90%);text-align:center';
    const t = document.createElement('div'); t.className = 't'; t.style.fontWeight = 'bold';
    const p = document.createElement('progress'); p.style.cssText = 'width:100%;margin:10px 0';
    const d = document.createElement('div'); d.className = 'd'; d.style.cssText = 'color:#666;font-size:12px;white-space:pre-wrap;text-align:left';
    const b = document.createElement('button'); b.textContent = '關閉'; b.style.marginTop = '8px'; b.onclick = () => { // 連同其他 frame 的遮罩一起關（同源 frame 可直接存取）
      const rm = (w) => { try { w.document.getElementById('cgu-dl-overlay')?.remove(); } catch {} for (let i = 0; i < w.frames.length; i++) rm(w.frames[i]); };
      rm(top);
    };
    box.append(t, p, d, b);
    if (innerWidth >= 400) o.append(box); // 窄的側欄 frame 只蓋遮罩，不放進度框
    (document.body?.tagName === 'BODY' ? document.body : document.documentElement).append(o);
  }
  if (!o.querySelector('.t')) return;
  o.querySelector('.t').textContent = s.title;
  o.querySelector('.d').textContent = s.detail || '';
  const p = o.querySelector('progress');
  if (s.value == null) p.removeAttribute('value'); else p.value = s.value;
}
