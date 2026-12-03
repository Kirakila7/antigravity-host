import { tr } from './i18n.js';
import { $, esc, icon, api } from './ui.js';

export function findFiles(workspace, q = '') {
  return api('/api/files?' + new URLSearchParams({ workspace, q }));
}

function fileRow(file, label, selected) {
  return `<button class="explorer-file" data-path="${esc(file)}" title="${esc(file)}" aria-pressed="${file === selected}">${icon('file')}<span class="ellipsis">${esc(label)}</span></button>`;
}

function fileTree(files, expanded, selected) {
  const root = { folders: new Map(), files: [] };
  for (const file of files) {
    const parts = file.split('/');
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node.folders.has(part)) node.folders.set(part, { folders: new Map(), files: [] });
      node = node.folders.get(part);
    }
    node.files.push([file, parts.at(-1)]);
  }
  function draw(node, prefix) {
    const folders = [...node.folders].map(([name, child]) => {
      const dir = prefix + name;
      return `<details data-dir="${esc(dir)}" ${expanded.has(dir) ? 'open' : ''}><summary>${icon('chevron')}${icon('folder')}<span class="ellipsis">${esc(name)}</span></summary><div class="folder-children">${draw(child, dir + '/')}</div></details>`;
    });
    return folders.join('') + node.files.map(([file, label]) => fileRow(file, label, selected)).join('');
  }
  return draw(root, '');
}

export function createFileExplorer(workspace, attach) {
  const query = $('#fileQuery'), list = $('#workspaceFiles'), preview = $('#filePreview');
  let root, selected, opened, lines, visible, listing, searchId = 0, previewId = 0, timer;
  function paintMeta() {
    if (!opened) return;
    const { size, lineCount, truncated } = opened;
    const sizeText = size < 1024 ? size + ' B' : (size / 1024).toFixed(1) + ' KiB';
    $('#fileMeta').textContent = [tr(lineCount === 1 ? '{n} line' : '{n} lines', { n: lineCount.toLocaleString() }), sizeText,
      ...(truncated ? [tr('First 64 KiB shown')] : [])].join(' · ');
  }
  function paintCount() {
    if (!listing) return;
    const { count, truncated } = listing;
    $('#fileCount').textContent = (count ? tr(count === 1 ? '{n} file' : '{n} files', { n: count.toLocaleString() }) : tr('No matching files')) +
      (truncated ? ' · ' + tr('Listing limited') : '');
  }
  function clearPreview() {
    ++previewId;
    selected = opened = lines = null;
    preview.hidden = true;
    $('#fileCode code').textContent = '';
  }
  function renderCode() {
    const count = Math.min(lines.length, visible);
    $('#fileCode code').textContent = lines.slice(0, count).join('\n');
    $('#fileCode .line-numbers').textContent = Array.from({ length: count }, (_, i) => i + 1).join('\n');
    $('#moreFileLines').hidden = count === lines.length;
  }
  async function open(file) {
    const id = ++previewId;
    selected = file;
    opened = null;
    preview.hidden = false;
    $('#fileName').textContent = file;
    $('#fileMeta').textContent = tr('Reading…');
    $('#fileCode').hidden = true;
    $('#moreFileLines').hidden = true;
    $('#attachFileBtn').disabled = true;
    list.querySelectorAll('[data-path]').forEach(btn => btn.setAttribute('aria-pressed', String(btn.dataset.path === file)));
    try {
      const data = await api('/api/file?' + new URLSearchParams({ workspace: root, path: file }));
      if (id !== previewId || workspace() !== root) return;
      opened = data;
      lines = data.content ? data.content.split(/\r\n|[\n\r]/) : [];
      if (lines.at(-1) === '') lines.pop();
      visible = 250;
      renderCode();
      $('#fileCode').hidden = false;
      $('#attachFileBtn').disabled = false;
      paintMeta();
    } catch (err) { if (id === previewId) $('#fileMeta').textContent = err.message; }
  }
  async function load(id, refreshPreview) {
    const q = query.value.trim(), ws = root;
    try {
      const { files, truncated } = await findFiles(ws, q);
      if (id !== searchId || workspace() !== ws) return;
      const expanded = new Set([...list.querySelectorAll('details[open]')].map(el => el.dataset.dir));
      list.innerHTML = q ? files.map(file => fileRow(file, file, selected)).join('') : fileTree(files, expanded, selected);
      listing = { count: files.length, truncated };
      paintCount();
      if (refreshPreview && selected) void open(selected);
    } catch (err) {
      if (id !== searchId) return;
      list.replaceChildren();
      $('#fileCount').textContent = err.message;
      clearPreview();
    }
  }
  function refresh(debounce = false, refreshPreview = true) {
    const id = ++searchId;
    clearTimeout(timer);
    if (root !== workspace()) {
      root = workspace();
      list.replaceChildren();
      query.value = '';
      clearPreview();
    }
    if (!root) return;
    listing = null;
    $('#fileCount').textContent = tr('Finding files…');
    if (debounce) timer = setTimeout(() => load(id, refreshPreview), 120);
    else void load(id, refreshPreview);
  }
  query.oninput = () => refresh(true, false);
  $('#refreshFilesBtn').onclick = () => refresh();
  list.onclick = e => {
    const btn = e.target.closest('[data-path]');
    if (btn) void open(btn.dataset.path);
  };
  $('#moreFileLines').onclick = () => { visible += 500; renderCode(); };
  $('#attachFileBtn').onclick = () => { if (opened && workspace() === root) attach(opened.path); };
  return { refresh, localize() { paintCount(); paintMeta(); }, contextChanged() { if (root !== workspace()) refresh(); } };
}
