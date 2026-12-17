import { $, esc, icon, badge, baseName, sessionTitle, pref, savePref, api, copyText, downloadTranscript, notify, guarded } from './ui.js';
import { createTimeline, renderSessions } from './conversations.js';
import { createInspector } from './inspector.js';
import { createPalette } from './palette.js';
import { createArena } from './arena.js';
import { createComposerMenu } from './composer.js';
import { createComposerContext } from './composer-context.js';
import { createTerminal } from './terminal.js';
import { bindShell, getLanguage, locales, setLanguage, tr } from './i18n.js';
import { createAlerts } from './alerts.js';
import { createDoneView } from './done-view.js';
import { activity, estimateNote, statsText } from './telemetry.js';

const root = document.documentElement;
const paintShell = bindShell(document);
const url = new URL(location.href);
if (url.searchParams.has('token')) {
  sessionStorage.setItem('agy_host_token', url.searchParams.get('token'));
  url.searchParams.delete('token');
  history.replaceState(history.state, '', url);
}
const state = { sessions: [], workspaces: [], workspace: '', activeId: null, harnesses: {}, recipes: [], boot: null, demo: false };
const active = () => state.sessions.find(s => s.id === state.activeId);
let traceView = root.dataset.view === 'native' ? 'native' : 'studio';
const doneView = createDoneView(state, {
  openTrace(id) { setView(traceView); chooseSession(id); },
  showBoard: () => setView('done'),
  changeWorkspace: () => $('#switchWsBtn').click(),
});
const draftKey = () => state.activeId || 'new:' + state.workspace;
const defaults = { harness: 'agy', mode: 'auto', effort: 'high', sandbox: true };
const harnessDrafts = new Map();
const timeline = createTimeline(state);
const arena = createArena(state, async (parentId, noticeId, childId, messageId) => {
  const { session } = await api(`/api/sessions/${parentId}/arena/${noticeId}/adopt`, 'POST', { childId, messageId });
  const local = state.sessions.find(s => s.id === parentId);
  if (!local?.messages.some(m => m.adoptedFrom?.noticeId === noticeId)) upsert(session);
  chooseSession(parentId);
  notify(tr('Winner adopted in the parent conversation'));
});
const input = $('#promptInput');
const narrow = matchMedia('(max-width: 880px)');
let folded;
try { folded = new Set(JSON.parse(pref('folded', '[]'))); } catch { folded = new Set(); }
let activeDrawer = '', drawerOpener, editAction, source, frame, sending = false;
let dirty = new Set();
const acknowledging = new Set();
const activeTab = () => pref('tab_' + root.dataset.view, root.dataset.view === 'native' ? 'artifacts' : 'ecosystem');
const currentWorkspace = () => active()?.workspace || state.workspace;
const composerMenu = createComposerMenu(state, currentWorkspace, composerChanged);
const context = createComposerContext(draftKey, composerChanged);
const terminal = createTerminal(state, () => root.dataset.view === 'done' ? state.workspace : currentWorkspace());
const inspector = createInspector(state, active, openSession, file => { closeDrawer(); composerMenu.attach(file); });
const alerts = createAlerts(chooseSession);
// A revision draft can outlive a language change or a page reload.
const isRevision = () => Object.values(locales).some(messages => input.value.startsWith(messages['Revise this plan:']));
const revisionId = () => isRevision() && sessionStorage.getItem('agy_revision_' + draftKey());
let newIsolation = pref('new_isolation', 'false') === 'true';
const isolateDraft = () => Boolean(active()?.worktree) || (sessionStorage.getItem('agy_isolate_' + draftKey()) ?? String(!active() && newIsolation)) === 'true';

function rememberDraft() {
  const key = 'agy_draft_' + draftKey();
  if (input.value) sessionStorage.setItem(key, input.value);
  else sessionStorage.removeItem(key);
}
function composerChanged() {
  if (!isRevision()) sessionStorage.removeItem('agy_revision_' + draftKey());
  rememberDraft();
  syncComposer();
}
function upsert(session) {
  const i = state.sessions.findIndex(s => s.id === session.id);
  if (i < 0) state.sessions.unshift(session);
  else state.sessions[i] = session;
  const project = session.projectWorkspace || session.workspace;
  if (!state.workspaces.includes(project)) state.workspaces.push(project);
}
function sidebar() {
  $('#wsPath').textContent = baseName(active()?.projectWorkspace || currentWorkspace());
  $('#switchWsBtn').title = currentWorkspace();
  renderSessions(state, root.dataset.view, folded);
}
function syncSendButton() {
  $('#sendBtn').disabled = sending || !state.boot || context.isReading() || (!input.value.trim() && !context.files().length) || active()?.worktree?.released === true;
  for (const card of document.querySelectorAll('[data-showcase]')) card.disabled = sending || !state.boot || Boolean(active()?.worktree?.released);
}
function syncComposer() {
  const s = active(), settings = s || defaults;
  const harness = harnessDrafts.get(draftKey()) || settings.harness;
  $('#harnessSelect').value = harness;
  $('#modeSelect').value = revisionId() ? 'plan' : settings.mode;
  $('#modeSelect').disabled = Boolean(revisionId());
  $('#effortSelect').querySelector('[value="persistent"]').hidden = harness !== 'codex';
  $('#effortSelect').value = settings.effort === 'persistent' && harness !== 'codex' ? 'high' : settings.effort;
  $('#sandboxBtn').innerHTML = icon(settings.sandbox ? 'lock' : 'unlock');
  $('#sandboxBtn').setAttribute('aria-pressed', String(settings.sandbox));
  $('#sandboxBtn').title = tr(settings.sandbox ? 'Antigravity CLI sandbox on' : 'Antigravity CLI sandbox off');
  $('#newIsolationBtn').setAttribute('aria-pressed', String(newIsolation));
  $('#worktreeBtn').setAttribute('aria-pressed', String(isolateDraft()));
  $('#worktreeBtn').disabled = Boolean(s?.worktree) || sending;
  $('#worktreeBtn').title = s?.worktree ? s.worktree.branch + (s.worktree.released ? ' · ' + tr('removed') : ' · ' + tr('isolated session'))
    : tr('Isolated Worktree · start from committed HEAD, one branch per agent');
  $('#composerStatus').textContent = (state.demo || s?.simulated || harness === 'demo' ? tr('Demo') + ' · ' : '') + (state.harnesses[harness]?.label || 'Antigravity');
  $('#stopBtn').hidden = s?.status !== 'running';
  $('#sendBtn').hidden = s?.status === 'running';
  syncSendButton();
}
function renderThread(withMessages = true) {
  doneView.render();
  const s = active();
  $('#activeTitle').textContent = s ? sessionTitle(s) : (root.dataset.view === 'native' ? tr('New conversation') : tr('New session'));
  $('#threadWorkspace').textContent = s?.worktree ? s.worktree.branch + (s.worktree.released ? ' · ' + tr('removed') : '') : baseName(currentWorkspace());
  $('#activeHarnessChip').innerHTML = s ? badge(s.harness, state.harnesses) : '';
  $('#threadMenuBtn').hidden = !s;
  $('#threadPinText').textContent = s?.pinned ? tr('Unpin conversation') : tr('Pin conversation');
  if (withMessages) timeline.sync(s);
  refreshActivity();
  terminal.paint();
  syncComposer();
  if (withMessages) inspector.contextChanged();
}
function acknowledge() {
  const s = active();
  if (!s?.unread || document.hidden || root.dataset.view === 'done' || acknowledging.has(s.id)) return;
  acknowledging.add(s.id);
  api('/api/sessions/' + s.id, 'PATCH', { unread: false }).then(() => {
    acknowledging.delete(s.id);
    if (s === active()) { s.unread = false; sidebar(); }
    // Another child can finish while this read acknowledgment is in flight.
    if (active()?.id === s.id && active().unread) acknowledge();
  }).catch(err => { acknowledging.delete(s.id); notify(err.message); });
}
function chooseSession(id, messageId, workspace = state.workspace) {
  if (id && root.dataset.view === 'done') setView(traceView);
  const s = state.sessions.find(s => s.id === id);
  if (id && !s) return;
  if (state.activeId !== id || (!id && state.workspace !== workspace)) {
    rememberDraft();
    context.cancelVoice();
    state.activeId = id;
    state.workspace = s?.projectWorkspace || s?.workspace || workspace;
    savePref('session', id || '');
    input.value = sessionStorage.getItem('agy_draft_' + draftKey()) || '';
    context.paint();
  }
  closeDrawer();
  closePopovers();
  sidebar();
  renderThread();
  if (messageId) timeline.jump(messageId);
  acknowledge();
}
function openSession(session) {
  // A newer streaming event may already have arrived before the POST response.
  if (!state.sessions.some(s => s.id === session.id)) upsert(session);
  chooseSession(session.id);
}
async function patchSession(id, patch) {
  const previous = state.sessions.find(s => s.id === id);
  const res = await api('/api/sessions/' + id, 'PATCH', patch);
  if (previous && state.sessions.find(s => s.id === id) === previous) {
    // Only metadata changed. Keep any deltas received during this request.
    Object.assign(previous, Object.fromEntries(Object.keys(patch).map(k => [k, res.session[k]])));
  }
  sidebar();
  if (state.activeId === id) renderThread(false);
}
async function createSession(settings = {}) {
  if (!state.boot) throw new Error(tr('Waiting for the host to connect.'));
  const res = await api('/api/sessions', 'POST', {
    workspace: active()?.projectWorkspace || currentWorkspace(), harness: $('#harnessSelect').value || defaults.harness,
    effort: $('#effortSelect').value, mode: $('#modeSelect').value,
    sandbox: $('#sandboxBtn').getAttribute('aria-pressed') === 'true', ...settings,
  });
  openSession(res.session);
  return res.session;
}
async function newSession() {
  await createSession({ isolatedWorktree: newIsolation });
  input.focus();
}
$('#newIsolationBtn').onclick = () => {
  newIsolation = !newIsolation;
  savePref('new_isolation', String(newIsolation));
  syncComposer();
};
$('#worktreeBtn').onclick = () => {
  sessionStorage.setItem('agy_isolate_' + draftKey(), String(!isolateDraft()));
  syncComposer();
};
async function switchWorkspace(path) {
  const res = await api('/api/workspaces', 'POST', { path });
  state.workspaces = res.workspaces;
  const recent = state.sessions.filter(s => (s.projectWorkspace || s.workspace) === res.activeWorkspace).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  chooseSession(root.dataset.view === 'done' ? null : recent?.id || null, null, res.activeWorkspace);
}
function closePopovers() {
  composerMenu.close();
  $('#hashMenu').hidden = true;
  $('#threadMenu').hidden = true;
  $('#threadMenuBtn').setAttribute('aria-expanded', 'false');
}

function syncDrawer() {
  for (const [id, toggle] of [['sidebar', 'openSidebarBtn'], ['inspector', 'openInspectorBtn']]) {
    const el = $('#' + id), open = activeDrawer === id;
    el.classList.toggle('open', open);
    el.inert = narrow.matches && !open;
    $('#' + toggle).setAttribute('aria-expanded', String(open));
    if (open) { el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); }
    else { el.removeAttribute('role'); el.removeAttribute('aria-modal'); }
  }
  $('#drawerScrim').hidden = !activeDrawer;
  $('#main').inert = Boolean(activeDrawer);
  $('.appbar').inert = Boolean(activeDrawer);
}
function closeDrawer() {
  const old = activeDrawer;
  activeDrawer = '';
  syncDrawer();
  if (old) drawerOpener?.focus({ preventScroll: true });
}
function openDrawer(id) {
  drawerOpener = document.activeElement;
  activeDrawer = id;
  closePopovers();
  syncDrawer();
  $('#' + id).querySelector('[data-close-drawer]').focus();
  if (id === 'inspector') inspector.select(activeTab());
}
$('#openSidebarBtn').onclick = () => openDrawer('sidebar');
$('#openInspectorBtn').onclick = () => openDrawer('inspector');
$('#drawerScrim').onclick = closeDrawer;
document.querySelectorAll('[data-close-drawer]').forEach(btn => btn.onclick = closeDrawer);
narrow.addEventListener('change', closeDrawer);

function preferences() {
  const drawer = $('#terminalDrawer');
  const container = root.dataset.view === 'done' ? document.body : $('#main');
  if (drawer.parentElement !== container) container.append(drawer);
  terminal.paint();
  document.querySelectorAll('[data-view-choice]').forEach(btn => btn.setAttribute('aria-pressed', String(btn.dataset.viewChoice === root.dataset.view)));
  $('#langBtn').setAttribute('aria-pressed', String(getLanguage() === 'zh'));
  $('#terminalBtn').title = tr('Workspace terminal') + ' · ' + terminalShortcut;
  const paper = root.dataset.theme === 'paper';
  $('#themeBtn').title = paper ? tr('Switch to dark theme') : tr('Switch to Warm Paper');
  $('#surfaceLabel').textContent = root.dataset.surface === 'mica' ? tr('Mica Floating') : tr('Flat');
  $('#surfaceBtn').setAttribute('aria-pressed', String(root.dataset.surface === 'mica'));
  document.querySelector('meta[name=theme-color]').content = paper ? '#f3f0e9' : root.dataset.view === 'native' ? '#101012' : '#12131b';
}
const nextView = { done: 'studio', studio: 'native', native: 'done' };
function setView(view = nextView[root.dataset.view]) {
  closeDrawer();
  closePopovers();
  if (view !== 'done') traceView = view;
  root.dataset.view = view;
  if (!root.dataset.mini) savePref('view', view);
  const address = new URL(location.href);
  if (address.searchParams.has('view')) {
    address.searchParams.set('view', view);
    history.replaceState(null, '', address);
  }
  doneView.render();
  preferences();
  sidebar();
  if (!active()) $('#activeTitle').textContent = view === 'native' ? tr('New conversation') : tr('New session');
  timeline.markTurn();
  acknowledge();
  inspector.select(activeTab());
}
function toggleTheme() {
  root.dataset.theme = root.dataset.theme === 'dark' ? 'paper' : 'dark';
  savePref('theme', root.dataset.theme);
  preferences();
}
function toggleSurface() {
  root.dataset.surface = root.dataset.surface === 'flat' ? 'mica' : 'flat';
  savePref('surface', root.dataset.surface);
  preferences();
}
function selectTab(tab) {
  savePref('tab_' + root.dataset.view, tab);
  inspector.select(tab);
}
for (const btn of $('.tabs').children) {
  btn.onclick = () => selectTab(btn.dataset.tab);
  btn.onkeydown = e => {
    if (!['ArrowRight', 'ArrowLeft'].includes(e.key)) return;
    e.preventDefault();
    const tabs = [...$('.tabs').children];
    const next = tabs[(tabs.indexOf(btn) + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
    next.focus();
    next.click();
  };
}

let paintForm;
function formDialog({ title, label, value = '', submit, note = '', selection = null }, onSubmit) {
  closePopovers();
  paintForm = () => {
    $('#editTitle').textContent = tr(title);
    $('#editLabel span').textContent = label ? tr(label) : '';
    $('#editSubmit').textContent = tr(submit);
    $('#editNote').textContent = note ? note() : '';
  };
  paintForm();
  $('#editLabel').hidden = !label;
  $('#editInput').value = value;
  $('#editNote').hidden = !note;
  $('#selectLabel').hidden = selection === null;
  if (selection !== null) $('#editSelect').value = selection;
  editAction = onSubmit;
  $('#editDialog').showModal();
  if (label) { $('#editInput').focus(); $('#editInput').select(); }
}
$('#editForm').onsubmit = guarded(async e => {
  e.preventDefault();
  const button = $('#editSubmit');
  button.disabled = true;
  try {
    await editAction($('#editInput').value.trim(), $('#editSelect').value);
    $('#editDialog').close();
  } finally { button.disabled = false; }
});
function handoff(target) {
  const s = active();
  if (!s) return;
  formDialog({ title: 'Handoff to harness', label: 'Additional instructions (optional)', submit: 'Start handoff', selection: target || (s.harness === 'claude' ? 'agy' : 'claude') }, async (note, targetHarness) => {
    const res = await api('/api/sessions/' + s.id + '/handoff', 'POST', { targetHarness, note });
    openSession(res.session);
  });
}
function showQr() {
  if (!state.boot) return;
  const available = state.boot.lanIps?.length;
  $('#qrHint').textContent = !available ? tr('Connect the host to a local network to pair a device.') :
    state.boot.hostMode === 'lan' ? tr('Scan on a device connected to the same network.') : tr('Restart this host with --lan, then scan on the same network.');
  $('#qrBox').innerHTML = available ? state.boot.qrSvg : '';
  $('#lanUrlBox').textContent = available ? state.boot.lanUrl : '';
  $('#copyLanBtn').hidden = !available;
  if (!$('#qrModal').open) $('#qrModal').showModal();
}
$('#copyLanBtn').onclick = guarded(() => copyText($('#lanUrlBox').textContent));
document.querySelectorAll('dialog').forEach(dialog => {
  dialog.addEventListener('click', e => {
    if (e.target.closest('[data-dismiss]') || e.target === dialog && !pointInside(e, dialog)) dialog.close();
  });
});
function pointInside(event, el) {
  const r = el.getBoundingClientRect();
  return event.clientX >= r.left && event.clientX <= r.right && event.clientY >= r.top && event.clientY <= r.bottom;
}

function insertHarness(id) {
  const text = input.value.replace(/(?:^|\s)#[\w-]*$/, '').trimStart();
  const directive = '#' + id;
  const leading = text.match(/^(?:#[\w-]+\s*)+/)?.[0].trim() || '';
  const tags = new Set(leading.split(/\s+/).filter(Boolean));
  tags.add(directive);
  input.value = [...tags].join(' ') + ' ' + text.slice(leading.length).trimStart();
  rememberDraft();
  closePopovers();
  syncComposer();
  input.focus();
}
function hashMenu(filter = '') {
  const items = [{ id: 'arena', label: tr('Compare side-by-side') }, ...Object.values(state.harnesses)].filter(h => (h.id + ' ' + h.label).toLowerCase().includes(filter.toLowerCase()));
  $('#hashMenu').innerHTML = items.map(h => `<button type="button" data-hash="${esc(h.id)}"><strong>#${esc(h.id)}</strong><span>${esc(h.label)}</span></button>`).join('');
  $('#hashMenu').hidden = !items.length;
}
$('#hashBtn').onclick = () => { composerMenu.close(); if ($('#hashMenu').hidden) hashMenu(); else closePopovers(); };
$('#hashMenu').onclick = e => {
  const btn = e.target.closest('[data-hash]');
  if (btn) insertHarness(btn.dataset.hash);
};
function suggest() {
  const match = input.value.match(/(?:^|\s)#([\w-]*)$/);
  if (match) hashMenu(match[1]); else $('#hashMenu').hidden = true;
  composerMenu.update();
}
input.oninput = () => { suggest(); composerChanged(); };
input.onclick = suggest;
input.onkeyup = e => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) suggest(); };
input.onkeydown = e => {
  if (composerMenu.keydown(e)) return;
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    $('#composerForm').requestSubmit();
  } else if (e.key === 'ArrowDown' && !$('#hashMenu').hidden) {
    e.preventDefault();
    $('#hashMenu button')?.focus();
  }
};
async function send(raw, sample = null) {
  const snippets = sample ? [] : context.files();
  const text = raw.trim() || (snippets.length ? tr('Review the attached files.') : '');
  if (!text || sending || context.isReading() || active()?.status === 'running' || active()?.worktree?.released || !state.boot) return;
  const initialKey = draftKey();
  const settings = {
    harness: $('#harnessSelect').value, effort: $('#effortSelect').value,
    mode: $('#modeSelect').value, sandbox: $('#sandboxBtn').getAttribute('aria-pressed') === 'true', isolatedWorktree: isolateDraft(),
    ...(sample && { mode: sample === 'plan' ? 'plan' : 'auto', isolatedWorktree: sample === 'worktrees' }),
    ...(!sample && revisionId() && { revisePlanMessageId: revisionId() }),
  };
  sending = true;
  context.cancelVoice();
  syncComposer();
  let s = active();
  try {
    const composedIn = currentWorkspace();
    let project = composedIn;
    if (state.demo && ['review', 'worktrees'].includes(sample)) {
      ({ workspace: project } = await api('/api/demo/workspace', 'POST', { workspace: composedIn, example: sample }));
      if (project !== composedIn) notify(tr('Opened the sample workspace for this demo.'));
    }
    if (!s || project !== composedIn) {
      s = await createSession({ ...settings, workspace: project, ...(sample && { isolatedWorktree: false }) });
      // The file picker showed the source workspace before this first isolated checkout existed.
      if (s.worktree && composedIn !== s.workspace) settings.attachmentWorkspace = composedIn;
      if (!sample) { context.move(initialKey, s.id); input.value = raw; rememberDraft(); }
    }
    $('#messages').scrollTop = $('#messages').scrollHeight;
    const result = await api('/api/sessions/' + s.id + '/prompt', 'POST', { prompt: text, ...settings, ...(snippets.length && { snippets }) });
    if (result.arena && state.activeId === s.id) openCompare(result);
    harnessDrafts.delete(s.id);
    if (!sample) {
      context.sent(s.id, snippets);
      if (sessionStorage.getItem('agy_draft_' + initialKey) === raw) sessionStorage.removeItem('agy_draft_' + initialKey);
      if (active()?.id === s.id && input.value === raw) { input.value = ''; composerChanged(); }
    }
    closePopovers();
  } finally { sending = false; syncComposer(); }
}
$('#composerForm').onsubmit = guarded(e => { e.preventDefault(); return send(input.value); });
$('#stopBtn').onclick = guarded(() => api('/api/sessions/' + state.activeId + '/stop', 'POST'));
function openCompare({ session, noticeId, children }) {
  for (const child of children) if (!state.sessions.some(s => s.id === child.id)) upsert(child);
  if (!active()?.messages.find(m => m.id === noticeId)?.arena) upsert(session);
  renderThread();
  arena.open(session.id, noticeId);
}
async function compare(noticeId) {
  const s = active();
  if (s.messages.find(m => m.id === noticeId)?.arena) return arena.open(s.id, noticeId);
  const result = await api(`/api/sessions/${s.id}/arena/${noticeId}/compare`, 'POST', { isolatedWorktree: isolateDraft() });
  if (state.activeId === s.id) openCompare(result);
}
$('#messages').onclick = guarded(e => {
  const action = e.target.closest('[data-plan-action]');
  if (action) {
    const id = state.activeId, messageId = action.closest('[data-mid]').dataset.mid, choice = action.dataset.planAction;
    if (choice === 'revise') {
      sessionStorage.setItem('agy_revision_' + id, messageId);
      if (!isRevision()) input.value = tr('Revise this plan:') + ' ' + input.value;
      composerChanged();
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
      return;
    }
    const card = action.closest('.approval-card');
    card.inert = true;
    return api('/api/sessions/' + id + '/approve', 'POST', {
      messageId, decision: choice === 'reject' ? 'reject' : 'approve', ...(choice !== 'reject' && { mode: choice }),
    }).then(({ session }) => {
      // The SSE stream may have already delivered a newer execution delta.
      const local = state.sessions.find(s => s.id === id);
      if (local?.messages.find(m => m.id === messageId)?.approval?.status === 'pending') {
        upsert(session); sidebar(); if (id === state.activeId) renderThread();
      }
    }).finally(() => { card.inert = false; });
  }
  const compareId = e.target.closest('[data-compare]')?.dataset.compare;
  if (compareId) return compare(compareId);
  const fork = e.target.closest('[data-fork], [data-fork-harness]');
  if (fork) {
    const s = active(), isolatedWorktree = isolateDraft();
    const createFork = async harness => {
      const { session } = await api('/api/sessions/' + s.id + '/fork', 'POST', {
        upToMessageId: fork.dataset.fork || fork.dataset.forkHarness, harness, isolatedWorktree,
      });
      openSession(session);
      input.focus();
    };
    if (fork.hasAttribute('data-fork-harness')) {
      return formDialog({ title: 'Fork from here', selection: s.harness, submit: 'Create fork' }, (_, harness) => createFork(harness));
    }
    fork.disabled = true;
    return createFork(s.harness).finally(() => { fork.disabled = false; });
  }
  const sample = e.target.closest('[data-showcase]')?.dataset.showcase, jump = e.target.closest('[data-jump-thread]');
  if (sample) {
    const prompts = {
      arena: '#arena ' + tr('Compare ways to preserve pinned sessions when loading older data.'),
      plan: '/plan ' + tr('Plan a round-trip test for saved sessions.'),
      worktrees: '#claude #codex ' + tr('Review session persistence on independent branches.'),
      review: '/review @README.md',
    };
    return send(prompts[sample], sample);
  }
  if (jump) chooseSession(jump.dataset.jumpThread);
});
$('#turnButtons').onclick = e => { const btn = e.target.closest('[data-mid-link]'); if (btn) timeline.jump(btn.dataset.midLink); };
$('#harnessSelect').onchange = e => {
  const value = e.target.value, s = active();
  if (s?.messages.length && value !== s.harness) { e.target.value = s.harness; handoff(value); }
  else { harnessDrafts.set(draftKey(), value); if (!s) defaults.harness = value; syncComposer(); }
};
async function setOption(key, value) {
  if (active()) {
    try { await patchSession(state.activeId, { [key]: value }); }
    finally { syncComposer(); }
  } else { defaults[key] = value; syncComposer(); }
}
$('#modeSelect').onchange = guarded(e => setOption('mode', e.target.value));
$('#effortSelect').onchange = guarded(e => setOption('effort', e.target.value));
$('#sandboxBtn').onclick = guarded(() => setOption('sandbox', $('#sandboxBtn').getAttribute('aria-pressed') !== 'true'));
$('#newSessionBtn').onclick = guarded(newSession);
$('#switchWsBtn').onclick = () => formDialog({ title: 'Open workspace', label: 'Local directory', value: currentWorkspace(), submit: 'Open workspace' }, switchWorkspace);
$('#sessionList').onclick = guarded(e => {
  const fold = e.target.closest('[data-fold]'), pin = e.target.closest('[data-pin]'), link = e.target.closest('[data-session]');
  if (fold) {
    const key = fold.dataset.fold;
    if (folded.has(key)) folded.delete(key); else folded.add(key);
    savePref('folded', JSON.stringify([...folded]));
    sidebar();
    $('#sessionList').querySelector('[data-fold="' + CSS.escape(key) + '"]')?.focus();
  } else if (pin) {
    const s = state.sessions.find(s => s.id === pin.dataset.pin);
    if (s) return patchSession(s.id, { pinned: !s.pinned });
  } else if (link) chooseSession(link.dataset.session);
});
$('#threadMenuBtn').onclick = () => {
  $('#threadMenu').hidden = !$('#threadMenu').hidden;
  $('#threadMenuBtn').setAttribute('aria-expanded', String(!$('#threadMenu').hidden));
};
document.addEventListener('click', guarded(e => {
  if (!e.target.closest('.menu-wrap')) { $('#threadMenu').hidden = true; $('#threadMenuBtn').setAttribute('aria-expanded', 'false'); }
  if (!e.target.closest('.composer')) { $('#hashMenu').hidden = true; composerMenu.close(); }
  const action = e.target.closest('[data-action]')?.dataset.action;
  if (!action) return;
  closePopovers();
  const s = active();
  if (action === 'theme') toggleTheme();
  if (action === 'qr') showQr();
  if (action === 'handoff') handoff();
  if (s && ['export-md', 'export-json'].includes(action)) return downloadTranscript(s.id, action.slice(7));
  if (action === 'pin' && s) return patchSession(s.id, { pinned: !s.pinned });
  if (action === 'rename' && s) formDialog({ title: 'Rename conversation', label: 'Title', value: s.title, submit: 'Save' }, title => patchSession(s.id, { title }));
  if (action === 'delete' && s) formDialog({ title: 'Delete conversation?', note: () => tr('This removes “{title}” and its child threads.', { title: s.title }), submit: 'Delete' }, () => api('/api/sessions/' + s.id, 'DELETE'));
}));

const palette = createPalette(state, () => [
  { label: tr('New session'), glyph: 'plus', run: newSession },
  { label: tr('New recipe'), detail: tr('Create or edit a slash command'), glyph: 'book', run: composerMenu.openEditor },
  { label: tr('Switch language · EN / 中文'), keywords: 'language english chinese 中文 语言', glyph: 'language', run: toggleLanguage },
  { label: tr('Toggle terminal'), keywords: 'terminal 终端', detail: terminalShortcut, glyph: 'terminal', run: terminal.toggle },
  ...alerts.actions(),
  { label: tr('Compare side-by-side') + ' · #arena', glyph: 'studio', run: () => insertHarness('arena') },
  ...(active() ? ['md', 'json'].map(format => ({ label: format === 'md' ? tr('Export Markdown') : tr('Export JSON'),
    glyph: 'file', run: () => downloadTranscript(state.activeId, format) })) : []),
  { label: tr('Switch UI Mode'), detail: { studio: 'Antigravity Native', native: '∞ D-one', done: 'Studio' }[root.dataset.view] + ' · Alt+V', glyph: 'studio', run: () => setView() },
  { label: tr('Toggle Dark / Paper Theme'), glyph: 'sun', run: toggleTheme },
  { label: tr('Toggle Flat / Mica Floating Surface'), detail: tr('Studio surface'), glyph: 'layers', run: () => {
    toggleSurface();
    if (root.dataset.view !== 'studio') notify(tr('Studio surface set to {surface}', { surface: $('#surfaceLabel').textContent }));
  } },
  { label: tr('Open QR Modal'), detail: tr('Pair a device'), glyph: 'qr', run: showQr },
], chooseSession, switchWorkspace, insertHarness);
$('#paletteBtn').onclick = () => palette.open();
const macKeys = /Mac|iPhone|iPad/.test(navigator.platform);
const terminalShortcut = macKeys ? '⌘ J' : 'Ctrl J';
$('#searchShortcut').textContent = macKeys ? '⌘ K' : 'Ctrl K';
$('#langBtn').onclick = toggleLanguage;
$('#surfaceBtn').onclick = toggleSurface;
$('#themeBtn').onclick = toggleTheme;
$('#qrBtn').onclick = showQr;
document.querySelectorAll('[data-view-choice]').forEach(btn => btn.onclick = () => setView(btn.dataset.viewChoice));
document.addEventListener('keydown', e => {
  if (e.isComposing || e.repeat) return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if ($('#palette').open) $('#palette').close();
    else if (!document.querySelector('dialog[open]')) { closeDrawer(); palette.open(); }
  } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j' && !document.querySelector('dialog[open]')) {
    e.preventDefault(); closeDrawer(); terminal.toggle();
  } else if (e.altKey && (e.code === 'KeyV' || e.key.toLowerCase() === 'v')) {
    e.preventDefault(); setView();
  } else if (e.key === 'Escape' && !document.querySelector('dialog[open]')) {
    if (!activeDrawer && !$('#terminalDrawer').hidden && $('#terminalDrawer').contains(document.activeElement)) terminal.close();
    closePopovers(); closeDrawer();
  } else if (e.key === 'Tab' && activeDrawer && !document.querySelector('dialog[open]')) {
    const buttons = [...$('#' + activeDrawer).querySelectorAll('button:not([disabled]), input, select, summary, [tabindex="0"]')].filter(el => el.offsetParent && el.tabIndex >= 0);
    const edge = e.shiftKey ? buttons[0] : buttons.at(-1);
    if (document.activeElement === edge) { e.preventDefault(); (e.shiftKey ? buttons.at(-1) : buttons[0])?.focus(); }
  }
});

let connected;
function connection(online) {
  connected = online;
  $('#connectionDot').classList.toggle('connected', online);
  $('#connectionLabel').textContent = online ? state.demo ? tr('Demo host') : state.boot?.hostMode === 'lan' ? tr('LAN host') : tr('Local host') : tr('Reconnecting…');
}
function toggleLanguage() { changeLanguage(getLanguage() === 'en' ? 'zh' : 'en'); }
function changeLanguage(language) {
  if (language === getLanguage()) return;
  setLanguage(language);
  paintShell();
  context.cancelVoice();
  preferences(); sidebar(); renderThread(); inspector.localize();
  if (connected !== undefined) connection(connected);
  else $('#connectionLabel').textContent = tr('Connecting…');
  composerMenu.localize(); alerts.paint(); palette.refresh();
  if (!$('#hashMenu').hidden) suggest();
  if ($('#editDialog').open) paintForm();
  if ($('#qrModal').open) showQr();
}
window.addEventListener('storage', e => {
  if (e.key === 'agy_host_lang' && Object.hasOwn(locales, e.newValue)) changeLanguage(e.newValue);
});
function refreshActivity() {
  const hud = $('#turnHud');
  const messages = active()?.messages || [];
  let latest, live;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'assistant') continue;
    const running = m.status === 'running' || m.delegationResults?.some(r => r.status === 'running');
    if (!latest || running) {
      const stats = activity(m, state.sessions);
      latest ??= stats;
      if (running) { timeline.metrics(m, stats); live ??= stats; }
    }
  }
  const stats = live || latest;
  hud.hidden = !stats;
  if (stats) {
    hud.classList.toggle('live', stats.running);
    hud.title = tr(estimateNote);
    const value = statsText(stats);
    if (hud.textContent !== value) hud.textContent = value;
  }
  arena.refresh();
}
setInterval(() => {
  if (!document.hidden && (active()?.status === 'running' || $('#turnHud').classList.contains('live'))) refreshActivity();
}, 500);
function streamUpdate(sid, mid) {
  if (sid === state.activeId) dirty.add(mid);
  else if (!$('#arenaDialog').open && !active()?.messages.some(m => m.delegationResults?.some(r => r.childId === sid))) return;
  if (!frame) frame = requestAnimationFrame(() => {
    frame = 0;
    if (dirty.size) timeline.sync(active(), dirty);
    dirty.clear();
    inspector.renderArtifacts();
    refreshActivity();
  });
}
function connect() {
  if (source) return;
  const token = sessionStorage.getItem('agy_host_token');
  source = new EventSource('/api/events' + (token ? '?' + new URLSearchParams({ token }) : ''));
  const on = (event, fn) => source.addEventListener(event, e => fn(JSON.parse(e.data)));
  source.onerror = () => connection(false);
  on('ready', () => connection(true));
  for (const event of ['goal_created', 'goal_updated', 'goal_deleted']) on(event, doneView.update);
  on('snapshot', data => {
    doneView.snapshot(data.goals);
    state.sessions = data.sessions;
    state.workspaces = data.workspaces;
    state.recipes = data.recipes;
    composerMenu.recipesChanged();
    if (state.activeId && !active()) chooseSession(state.sessions[0]?.id || null);
    else { sidebar(); renderThread(); acknowledge(); }
    inspector.runFinished(currentWorkspace());
  });
  on('workspaces_updated', data => { state.workspaces = data.workspaces; sidebar(); });
  on('recipes_updated', ({ recipes }) => { state.recipes = recipes; composerMenu.recipesChanged(); });
  on('ecosystem_updated', ({ agy }) => {
    state.boot.agy = agy;
    if (activeTab() === 'ecosystem') inspector.select('ecosystem');
  });
  function update({ session, changedFields }) {
    upsert(session);
    sidebar();
    if (session.id === state.activeId) { renderThread(!changedFields); acknowledge(); }
    else if ($('#arenaDialog').open) refreshActivity();
  }
  on('session_created', update);
  on('session_updated', update);
  on('session_done', data => { update(data); void alerts.completed(data, state.activeId); inspector.runFinished(data.session.workspace); });
  for (const event of ['thought_delta', 'tool_event', 'message_delta']) on(event, data => {
    const s = state.sessions.find(s => s.id === data.sessionId);
    const m = s?.messages.at(-1)?.id === data.messageId ? s.messages.at(-1) : s?.messages.find(m => m.id === data.messageId);
    if (!m) return;
    if (event === 'tool_event') {
      const tool = m.tools.find(t => t.id === data.tool.id);
      if (tool) Object.assign(tool, data.tool); else m.tools.push(data.tool);
    } else if (event === 'thought_delta') m.thoughts += data.text;
    else m.content += data.text;
    if (data.thoughtDurationMs != null) m.thoughtDurationMs = data.thoughtDurationMs;
    streamUpdate(s.id, m.id);
  });
  on('session_deleted', ({ id, ids = [id] }) => {
    state.sessions = state.sessions.filter(s => !ids.includes(s.id));
    if (ids.includes(state.activeId)) chooseSession(state.sessions[0]?.id || null);
    else { sidebar(); renderThread(); }
  });
  on('done_synced', inspector.taskSynced);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) acknowledge(); });
async function boot() {
  try {
    const b = await api('/api/bootstrap');
    Object.assign(state, { boot: b, demo: b.demo, workspace: b.activeWorkspace, workspaces: b.workspaces, sessions: b.sessions, harnesses: b.harnesses, recipes: b.recipes });
    const saved = url.searchParams.get('session') || pref('session', null);
    const initial = saved === '' ? null : state.sessions.find(s => s.id === saved) || state.sessions[0];
    state.activeId = initial?.id || null;
    if (initial) state.workspace = initial.projectWorkspace || initial.workspace;
    input.value = sessionStorage.getItem('agy_draft_' + draftKey()) || '';
    const options = Object.values(state.harnesses).map(h => `<option value="${esc(h.id)}">${esc(h.short)}</option>`).join('');
    $('#harnessSelect').innerHTML = $('#editSelect').innerHTML = options;
    doneView.init(options);
    doneView.snapshot(b.goals);
    context.paint();
    $('#version').textContent = 'v' + b.version;
    preferences(); syncDrawer(); sidebar(); renderThread(); inspector.select(activeTab()); connect();
    if (url.searchParams.has('session')) {
      if (initial?.id === saved) timeline.jump(url.searchParams.get('turn'));
      url.searchParams.delete('session'); url.searchParams.delete('turn');
      history.replaceState(history.state, '', url);
    }
  } catch (err) {
    $('#connectionLabel').textContent = tr('Host unavailable');
    $('#entries').textContent = err.message;
    setTimeout(boot, 5000);
  }
}
$('#connectionLabel').textContent = tr('Connecting…');
preferences();
syncDrawer();
timeline.sync(null);
syncComposer();
void boot();
if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('/sw.js').catch(() => {});
