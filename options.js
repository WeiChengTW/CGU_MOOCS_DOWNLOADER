const $ = (id) => document.getElementById(id);
const msg = (t) => ($('saved').textContent = t);

const applyTheme = (t) => (document.documentElement.style.colorScheme = t === 'system' ? '' : t);

function renderPreview() {
  const dir = $('dir').value.split(/[\\/]/).map((s) => s.trim()).filter((s) => s && !/^\.+$/.test(s));
  const parts = ['下載', ...dir, '課程名稱'];
  if ($('sectionFolders').checked) parts.push('章節名稱');
  parts.push(($('numberPrefix').checked ? '03_' : '') + '講義名稱.pdf');
  $('preview').textContent = parts.join('/');
}

chrome.storage.local.get(SETTINGS_DEFAULTS).then((s) => {
  $('dir').value = s.downloadDir;
  $('numberPrefix').checked = s.numberPrefix;
  $('sectionFolders').checked = s.sectionFolders;
  $('conflict').value = s.conflict;
  $('theme').value = s.theme;
  applyTheme(s.theme);
  renderPreview();
});

// 變更即自動儲存
async function save() {
  renderPreview();
  await chrome.storage.local.set({
    downloadDir: $('dir').value.trim(),
    numberPrefix: $('numberPrefix').checked,
    sectionFolders: $('sectionFolders').checked,
    conflict: $('conflict').value,
    theme: $('theme').value,
  });
  applyTheme($('theme').value);
  msg('已自動儲存');
}
for (const id of ['dir', 'numberPrefix', 'sectionFolders', 'conflict', 'theme']) {
  $(id).addEventListener(id === 'dir' ? 'input' : 'change', save);
}

$('clear').onclick = async () => {
  await chrome.storage.local.remove('downloaded');
  msg('已清除下載紀錄');
};
