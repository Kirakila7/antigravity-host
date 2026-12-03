import { tr } from './i18n.js';
import { $, esc, icon, api, copyText, notify, guarded } from './ui.js';
import { extractArtifacts, colorDiff, renderMarkdown } from './markdown.js';
import { createFileExplorer } from './files.js';

export function createInspector(state, active, openSession, attachFile) {
  let tab, gitRequest = 0, diffRequest = 0, gitWorkspace, selectedFile, diff, linesVisible;
  let member = '', gitLoading = false, fileListHTML;
  let artifacts = [], artifactHTML, artifactSession, taskRequest = 0, tasks = [];
  const tasksPending = new Set(), artifactCache = new Map();
  const workspace = () => active()?.workspace || state.workspace;
  const explorer = createFileExplorer(workspace, attachFile);
  const pane = id => $('#pane-' + id);
  const empty = (glyph, heading, body) => `<div class="pane-empty">${icon(glyph)}<h3>${esc(heading)}</h3><p>${esc(body)}</p></div>`;

  function renderArtifacts() {
    if (tab !== 'artifacts') return;
    const s = active();
    if (s?.id !== artifactSession) { artifactCache.clear(); artifactSession = s?.id; }
    artifacts = (s?.messages || []).flatMap(m => {
      if (m.role !== 'assistant' || m.delegationResults) return [];
      let cached = artifactCache.get(m.id);
      if (!cached || cached.content !== m.content) {
        cached = { content: m.content, items: extractArtifacts([m]) };
        artifactCache.set(m.id, cached);
      }
      return cached.items;
    });
    const html = artifacts.length ? artifacts.map((a, i) => `<article class="artifact">
      <div class="artifact-head"><span class="artifact-icon">${icon(a.type === 'code' ? 'code' : 'file')}</span><div><small>${esc(tr(a.type))}</small><h3>${esc(a.title)}</h3></div>
      <button class="icon-btn" data-copy-artifact="${i}" aria-label="${esc(tr('Copy {title}', { title: a.title }))}" title="${tr('Copy')}">${icon('copy')}</button></div>
      <div class="artifact-body">${a.type === 'code' ? '<pre><code>' + esc(a.text) + '</code></pre>' : renderMarkdown(a.text)}</div>
      </article>`).join('') : empty('file', tr('No artifacts yet'), tr('Plans and code from this conversation will appear here.'));
    if (html !== artifactHTML) { pane('artifacts').innerHTML = html; artifactHTML = html; }
  }
  pane('artifacts').onclick = guarded(async e => {
    const copy = e.target.closest('[data-copy-artifact]');
    if (copy) await copyText(artifacts[Number(copy.dataset.copyArtifact)].text);
  });

  function renderEcosystem() {
    if (!state.boot) return;
    const { agy } = state.boot;
    const harnesses = Object.values(state.harnesses).filter(h => h.id !== 'demo');
    const items = harnesses.map(h => `<div class="eco-row" title="${esc(h.path || tr('CLI not found'))}"><i class="engine-dot" style="--agent:${esc(h.color)}"></i><span>${esc(h.label)}</span><small class="${h.installed ? 'success' : ''}">${h.installed ? tr('Installed') : tr('Unavailable')}</small></div>`).join('');
    const plugins = agy?.plugins || [], servers = agy?.mcpServers || [];
    pane('ecosystem').innerHTML = `<div class="section-head"><h3>${tr('Harnesses')}</h3><small>${tr('{n} installed', { n: harnesses.filter(h => h.installed).length })}</small></div>${items}
      <div class="section-head"><h3>${tr('AGY plugins')}</h3><small>${plugins.length}</small></div>
      ${plugins.map(p => `<div class="eco-row" title="${esc(p.components)}">${icon('layers')}<span>${esc(p.name)}</span><small>${esc(p.version || tr(p.status))}</small></div>`).join('') || '<p class="muted">' + tr('No plugins discovered.') + '</p>'}
      <div class="section-head"><h3>${tr('MCP servers')}</h3><small>${servers.length}</small></div>
      ${servers.map(m => `<div class="eco-row">${icon('terminal')}<span>${esc(m)}</span></div>`).join('') || '<p class="muted">' + tr('No servers configured.') + '</p>'}`;
  }

  function renderDiff() {
    const box = $('#diffViewer');
    if (!diff) { box.replaceChildren(); return; }
    const lines = (diff.preview ?? diff.diff ?? '').split('\n');
    const body = diff.kind === 'binary' ? '<p>' + tr('Binary file · no UTF-8 preview.') + '</p>' :
      diff.kind === 'diff' && !diff.diff ? '<p>' + tr('No changes in this file.') + '</p>' :
      `<pre class="diff-code"><code>${colorDiff(lines.slice(0, linesVisible), diff.kind === 'preview')}</code></pre>`;
    const label = diff.kind === 'preview' ? tr('Untracked · UTF-8 preview') : diff.kind === 'binary' ? tr('Untracked') :
      [diff.staged && tr('Staged'), diff.unstaged && tr('Working tree')].filter(Boolean).join(' + ') || tr('Unified diff');
    box.innerHTML = `<header class="diff-head"><small>${esc(label)}</small><strong>${esc(diff.file)}</strong></header>${body}
      ${lines.length > linesVisible ? '<button class="secondary" data-more-lines>' + tr('Show more lines') + '</button>' : ''}
      ${diff.truncated ? '<p class="muted">' + tr('Output truncated at the size limit.') + '</p>' : ''}`;
  }
  function gitQuery(extra = {}) {
    return new URLSearchParams({ workspace: workspace(), ...(member && { worktree: member }), ...extra });
  }
  async function openFile(file, refresh = false) {
    selectedFile = file;
    const request = ++diffRequest;
    if (!refresh) { diff = null; $('#diffViewer').textContent = tr('Loading diff…'); }
    for (const btn of $('#gitFiles').querySelectorAll('button')) btn.setAttribute('aria-pressed', String(btn.dataset.file === file));
    try {
      const result = await api('/api/git/diff?' + gitQuery({ file }));
      if (request !== diffRequest) return;
      if (refresh && diff && diff.diff === result.diff && diff.preview === result.preview && diff.kind === result.kind &&
          diff.staged === result.staged && diff.unstaged === result.unstaged && diff.truncated === result.truncated) return;
      diff = result;
      if (!refresh || !linesVisible) linesVisible = 250;
      renderDiff();
    } catch (err) {
      if (request === diffRequest) $('#diffViewer').textContent = err.message;
    }
  }
  async function refreshGit() {
    const ws = workspace(), request = ++gitRequest;
    if (!ws) return;
    gitLoading = true;
    if (gitWorkspace !== ws) {
      gitWorkspace = ws;
      member = '';
      fileListHTML = null;
      ++diffRequest;
      diff = selectedFile = null;
      $('#gitBranch').textContent = tr('Changes');
      $('#gitFiles').textContent = tr('Reading workspace…');
      $('.worktree-picker').hidden = true;
      renderDiff();
    }
    try {
      const git = await api('/api/git?' + gitQuery());
      if (request !== gitRequest || workspace() !== ws || tab !== 'changes') return;
      $('#gitBranch').textContent = git.isRepo ? git.branch : tr('Changes');
      const files = git.files || [];
      const html = files.length ? files.map(f => `<button class="file-row" data-file="${esc(f.path)}" title="${esc(f.path)}"><code>${esc(f.status.trim())}</code><span>${esc(f.path)}</span>${icon('chevron')}</button>`).join('') + (git.truncated ? '<p>' + tr('File listing truncated.') + '</p>' : '')
        : empty('branch', git.isRepo ? tr('Working tree clean') : tr('No Git repository'), member || ws);
      if (html !== fileListHTML) { $('#gitFiles').innerHTML = html; fileListHTML = html; }
      if (files.some(f => f.path === selectedFile)) await openFile(selectedFile, true);
      else { ++diffRequest; selectedFile = diff = null; renderDiff(); }
      if (git.isRepo) {
        const { worktrees } = await api('/api/worktrees?' + new URLSearchParams({ workspace: ws }));
        if (request !== gitRequest || workspace() !== ws || tab !== 'changes') return;
        const picker = $('#gitWorktree');
        const options = worktrees.map(t => `<option value="${esc(t.current ? '' : t.path)}" title="${esc(t.path)}">${esc(t.branch)} · ${tr('{n} changed', { n: t.changedFileCount ?? '—' })}${t.current ? ' · ' + tr('current') : ''}</option>`).join('');
        if (picker.innerHTML !== options) { picker.innerHTML = options; picker.value = member; }
        $('.worktree-picker').hidden = worktrees.length <= 1;
      } else $('.worktree-picker').hidden = true;
    } catch (err) {
      if (request !== gitRequest) return;
      if (member) { chooseMember(''); return; }
      fileListHTML = null;
      $('#gitFiles').textContent = err.message;
    } finally { if (request === gitRequest) gitLoading = false; }
  }
  function chooseMember(next) {
    member = next;
    ++diffRequest;
    selectedFile = diff = null;
    renderDiff();
    void refreshGit();
  }
  $('#gitWorktree').onchange = e => chooseMember(e.target.value);
  setInterval(() => {
    if (tab === 'changes' && !gitLoading && !document.hidden && !$('#inspector').inert) void refreshGit();
  }, 3000);
  $('#gitFiles').onclick = e => {
    const btn = e.target.closest('[data-file]');
    if (btn) void openFile(btn.dataset.file);
  };
  $('#diffViewer').onclick = e => {
    if (e.target.closest('[data-more-lines]')) { linesVisible += 500; renderDiff(); }
  };
  $('#refreshGitBtn').onclick = refreshGit;

  function renderTasks() {
    $('#doneTaskList').innerHTML = tasks.map(t => {
      const running = tasksPending.has(t.id) || state.sessions.some(s => s.doneTaskId === t.id && s.status === 'running');
      return `<div class="task-row ${t.done ? 'complete' : ''}"><i>${t.done ? '✓' : '○'}</i><span>${esc(t.text)}</span>${t.done ? '' : `<button class="secondary" data-task="${esc(t.id)}" ${running ? 'disabled' : ''}>${running ? tr('Running') : tr('Dispatch')}</button>`}</div>`;
    }).join('');
  }
  async function refreshTasks() {
    const request = ++taskRequest;
    try {
      const result = await api('/api/done/tasks');
      if (request !== taskRequest) return;
      tasks = result.ok ? result.data?.tasks || [] : [];
      $('#doneStatus').textContent = result.ok ? (tasks.length ? tr('Connected · successful runs check off their task.') : tr('Connected · no tasks.')) : tr('D-one offline') + ' · ' + result.error;
    } catch (err) {
      if (request !== taskRequest) return;
      tasks = [];
      $('#doneStatus').textContent = err.message;
    }
    renderTasks();
  }
  $('#refreshDoneBtn').onclick = refreshTasks;
  $('#doneTaskList').onclick = guarded(async e => {
    const btn = e.target.closest('[data-task]');
    const task = btn && tasks.find(t => String(t.id) === btn.dataset.task);
    if (!task || tasksPending.has(task.id) || btn.disabled) return;
    tasksPending.add(task.id);
    renderTasks();
    try {
      const res = await api('/api/done/run', 'POST', { taskId: task.id, text: task.text, workspace: workspace(), harness: $('#harnessSelect').value });
      openSession(res.session);
    } finally { tasksPending.delete(task.id); renderTasks(); }
  });
  setInterval(() => { if (tab === 'done' && !document.hidden) void refreshTasks(); }, 12000);

  function select(next) {
    tab = next;
    for (const btn of $('.tabs').children) {
      const chosen = btn.dataset.tab === tab;
      btn.setAttribute('aria-selected', String(chosen));
      btn.tabIndex = chosen ? 0 : -1;
      pane(btn.dataset.tab).hidden = !chosen;
    }
    if (tab === 'changes') void refreshGit();
    if (tab === 'files') explorer.refresh();
    if (tab === 'artifacts') renderArtifacts();
    if (tab === 'ecosystem') renderEcosystem();
    if (tab === 'done') void refreshTasks();
  }
  return {
    select, renderArtifacts,
    localize() {
      artifactCache.clear();
      if (tab === 'files') explorer.localize();
      else if (tab) { renderDiff(); select(tab); }
    },
    contextChanged() {
      if (tab === 'changes' && workspace() !== gitWorkspace) void refreshGit();
      if (tab === 'files') explorer.contextChanged();
      if (tab === 'artifacts') renderArtifacts();
      if (tab === 'done') renderTasks();
    },
    runFinished(ws) {
      if (tab === 'changes' && (ws === workspace() || ws === member)) void refreshGit();
      if (tab === 'files' && ws === workspace()) explorer.refresh();
    },
    taskSynced(result) {
      if (result.ok === false) notify(tr('D-one could not check off the task') + ' · ' + result.error);
      if (tab === 'done') void refreshTasks();
    },
  };
}
