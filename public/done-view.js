import { $, api, baseName, esc, guarded, hostResponse, icon, notify } from './ui.js';
import { tr } from './i18n.js';

const running = goal => ['planning', 'executing', 'verifying', 'retrying'].includes(goal.phase);
const phases = { planning: 'Planning', executing: 'Executing', verifying: 'Verifying', retrying: 'Retrying',
  needs_human: 'Needs You', queued: 'Queued', done: 'Done', stopped: 'Stopped', failed: 'Failed' };
const modes = { 'dry-run': 'Dry-run', guide: 'Guide', background: 'Background', drive: 'Drive' };
const groups = [
  ['Needs You', goal => goal.phase === 'needs_human' || goal.phase === 'failed'],
  ['Running ∞', running], ['Queued', goal => goal.phase === 'queued'],
  ['Done ✓', goal => goal.phase === 'done'], ['Stopped', goal => goal.phase === 'stopped'],
];
const button = (action, label) => `<button data-goal-action="${action}">${esc(tr(label))}</button>`;

function skyStrip(goal) {
  const action = tr(goal.pendingAction?.description || goal.lastSummary || goal.lastAction?.description || 'Observing');
  return `<div class="sky-strip" data-id="${goal.id}">
    ${goal.frameId ? `<img data-frame="${esc(goal.frameId)}" alt="" hidden>` : ''}
    <span>Skydive · ${tr(modes[goal.safetyMode])}</span>
    <span class="ellipsis" title="${esc(action)}">${esc(action)}</span>
    ${running(goal) || goal.phase === 'needs_human' ? button('stop', 'Stop (Esc×2)') : ''}
  </div>`;
}

function card(goal, harnesses) {
  const progress = goal.mode === 'persistent' && goal.iteration
    ? '∞ ' + tr('Iter {current}/{max}', { current: goal.iteration - (goal.budgetStart || 0), max: goal.maxIterations }) + ' · ' : '';
  const question = goal.pendingAction && goal.pendingQuestion !== 'Confirm sending summary?'
    ? tr('Confirm {action}?', { action: goal.pendingQuestion.slice(8, -1) }) : tr(goal.pendingQuestion);
  const approval = goal.gate === 'approval' || goal.pendingAction;
  return `<article class="goal-row" data-id="${goal.id}" data-phase="${goal.phase}">
    <span class="goal-check" aria-hidden="true">${goal.phase === 'done' ? '✓' : ''}</span>
    <div class="goal-body"><div class="goal-title"><h3>${esc(goal.title)}</h3>
      <span>${progress}${tr(phases[goal.phase])}</span></div>
      ${goal.skydive ? skyStrip(goal) : ''}
      ${question ? `<p>${esc(question)}</p>` : ''}
      ${goal.instructions?.length && !goal.simulated ? `<ol>${goal.instructions.map(step => `<li>${esc(tr(step))}</li>`).join('')}</ol>` : ''}
      ${goal.phase === 'needs_human' && goal.gate === 'budget' ? `<pre>${esc(goal.lastVerifyOutput)}</pre>` : ''}
      ${goal.pendingAction?.text ? `<pre>${esc(goal.pendingAction.text)}</pre>` : ''}
      <div class="goal-actions">
        ${goal.phase === 'queued' ? button('start', 'Start') : ''}
        ${running(goal) ? button('pause', 'Pause') : ''}
        ${goal.phase === 'needs_human' ? (approval ? button('approve', 'Approve') + button('reject', 'Reject') : button('resume', 'Resume')) + button('note', 'Add note') : ''}
        <small>${esc(harnesses[goal.harness]?.short || goal.harness)}</small>
        ${goal.sessionId ? button('trace', 'Open Live Trace →') : ''}
        ${goal.archived ? button('restore', 'Restore') : !running(goal) && !question ? button('archive', 'Archive') : ''}
      </div>
    </div></article>`;
}

export function createDoneView(state, { openTrace, showBoard, changeWorkspace }) {
  const root = document.documentElement;
  const form = $('#goalForm');
  let goals = [], mode = 'quick', skydive = false, attached, doctor, audio, lastEscape = 0;
  let showArchive = false;
  let currentFrame, frameUrl;
  const mini = () => root.dataset.mini === '1';
  function unlockSound() {
    if (!window.AudioContext) return;
    try {
      audio ||= new AudioContext();
      audio.resume().catch(() => {});
    } catch {}
  }
  function checkSound() {
    if (audio?.state !== 'running' || document.hidden || root.dataset.view !== 'done') return;
    const tone = audio.createOscillator(), volume = audio.createGain(), now = audio.currentTime;
    tone.frequency.setValueAtTime(740, now);
    tone.frequency.exponentialRampToValueAtTime(1120, now + .06);
    volume.gain.setValueAtTime(.025, now);
    volume.gain.exponentialRampToValueAtTime(.0001, now + .14);
    tone.connect(volume).connect(audio.destination);
    tone.start(now);
    tone.stop(now + .15);
  }
  function setMode(value) {
    mode = value;
    for (const control of form.querySelectorAll('[data-goal-mode]')) control.setAttribute('aria-pressed', control.dataset.goalMode === mode);
  }
  function skySettings() {
    $('#skydiveToggle').setAttribute('aria-pressed', skydive);
    $('#skyOptions').hidden = !skydive;
    $('#goalIsolate').disabled = Boolean(attached);
    $('#goalReviewer').parentElement.hidden = $('#goalVerify').parentElement.hidden = skydive;
    const live = ['background', 'drive'].includes($('#safetyMode').value);
    $('#skyHint').textContent = state.demo ? tr('Simulated desktop. No live input.') : live
      ? tr('Live Mac control. GUI planning shares accessibility data with the selected agent.')
      : tr('Preview only. Try “open Safari” or use Codex or Claude for planning.');
    $('#skyHint').classList.toggle('danger', live && !state.demo);
    $('#skyDoctor').textContent = '● ' + tr(!doctor ? 'Check permissions' : doctor.demo ? 'Demo ready' : doctor.ok ? 'Permissions ready' : 'Check permissions');
    $('#skyLinks').hidden = !doctor || doctor.ok;
    if (doctor) {
      $('#skyAx').href = doctor.links.accessibility;
      $('#skyScreen').href = doctor.links.screenRecording;
    }
  }
  const diagnose = guarded(async () => {
    doctor = await api('/api/skydive/doctor');
    skySettings();
  });
  function toggleSky(value, session) {
    attached = session;
    skydive = value;
    $('#safetyMode').value = 'dry-run';
    if (value) {
      setMode('persistent');
      if (session) $('#goalHarness').value = session.harness;
      if (!state.demo && !['codex', 'claude'].includes($('#goalHarness').value)) $('#goalHarness').value = 'codex';
      diagnose();
    }
    render();
  }
  function showFrames() {
    for (const image of document.querySelectorAll('[data-frame]')) {
      if (image.dataset.frame !== currentFrame || !frameUrl) continue;
      image.src = frameUrl;
      image.hidden = false;
    }
  }
  async function loadFrame(id) {
    if (id === currentFrame) return showFrames();
    currentFrame = id;
    if (frameUrl) URL.revokeObjectURL(frameUrl);
    frameUrl = null;
    if (!id) return;
    try {
      const response = await hostResponse('/api/skydive/frames/' + id, 'GET', undefined, 'image/*');
      const blob = await response.blob();
      if (id === currentFrame) { frameUrl = URL.createObjectURL(blob); showFrames(); }
    } catch { /* Older frames expire from the local ring. */ }
  }
  function render() {
    const visible = goals.filter(goal => !goal.archived);
    const archived = goals.filter(goal => goal.archived);
    $('#miniNote').textContent = mini() ? tr('Full board') + ' ↗' : '↗ ' + tr('Mini Note');
    $('#goalDemo').hidden = !state.demo;
    $('#goalWorkspace').textContent = attached ? '↳ ' + attached.title + ' ×' : baseName(state.workspace) + ' ▾';
    $('#goalWorkspace').title = attached ? tr('Detach session') : state.workspace;
    skySettings();
    $('#goalList').innerHTML = groups.map(([label, filter]) => {
      const entries = visible.filter(filter);
      return entries.length ? `<section><h2>${tr(label)}</h2>${entries.map(goal => card(goal, state.harnesses)).join('')}</section>` : '';
    }).join('') || `<div class="note-empty">${icon('edit')}${tr('Your goals will appear here.')}${state.demo ? button('sample', 'Try a supervised demo') : ''}</div>`;
    if (archived.length) {
      const archive = `<section class="note-archive">${button('history', showArchive ? 'Hide archived' : 'Show archived')}
        ${showArchive ? archived.map(goal => card(goal, state.harnesses)).join('') : ''}</section>`;
      $('#goalList').insertAdjacentHTML('beforeend', archive);
    }
    const sky = visible.find(goal => goal.skydive && running(goal)) ||
      visible.find(goal => goal.skydive && goal.sessionId === state.activeId);
    $('#sessionSky').hidden = !sky;
    $('#sessionSky').innerHTML = sky ? skyStrip(sky) + (sky.phase === 'needs_human' ? button('board', 'Needs You') : '') : '';
    loadFrame(sky?.frameId || visible.find(goal => goal.frameId)?.frameId);
  }

  async function submit(queue) {
    if (!form.reportValidity() || $('#goalSubmit').disabled) return;
    unlockSound();
    $('#goalSubmit').disabled = $('#queueGoal').disabled = true;
    try {
      const { goal } = await api('/api/goals', 'POST', {
        prompt: $('#goalPrompt').value, workspace: state.workspace, harness: $('#goalHarness').value,
        mode, skydive, safetyMode: $('#safetyMode').value, sessionId: attached?.id,
        doneCriteria: $('#goalCriteria').value, verifyCommand: skydive ? '' : $('#goalVerify').value,
        reviewerHarness: skydive ? '' : $('#goalReviewer').value, isolatedWorktree: !attached && $('#goalIsolate').checked,
        maxIterations: Number($('#goalLimit').value), deadlineMinutes: Number($('#goalMinutes').value),
      });
      $('#goalPrompt').value = '';
      $('#safetyMode').value = 'dry-run';
      skySettings();
      if (!queue) await api('/api/goals/' + goal.id + '/start', 'POST');
    } finally { $('#goalSubmit').disabled = $('#queueGoal').disabled = false; }
  }
  const stop = guarded(async () => {
    await api('/api/skydive/stop', 'POST');
    notify(tr('Emergency stop'));
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.repeat) return;
    const now = Date.now();
    if (now - lastEscape < 700) { stop(); lastEscape = 0; }
    else lastEscape = now;
  }, true);
  $('#goalList').onclick = $('#sessionSky').onclick = guarded(async event => {
    const target = event.target.closest('[data-goal-action]');
    if (!target) return;
    let action = target.dataset.goalAction;
    if (action === 'stop') return stop();
    if (action === 'board') return showBoard();
    if (action === 'history') { showArchive = !showArchive; return render(); }
    if (action === 'sample') {
      toggleSky(true);
      $('#goalPrompt').value = tr('Prepare and send a project summary.');
      return submit(false);
    }
    const goal = goals.find(item => item.id === target.closest('[data-id]')?.dataset.id);
    if (!goal) return;
    if (action === 'trace') return openTrace(goal.sessionId);
    const route = '/api/goals/' + goal.id;
    if (action === 'archive' || action === 'restore') return api(route, 'PATCH', { archived: action === 'archive' });
    let note;
    if (action === 'note') {
      note = window.prompt(tr('Add a note before continuing'));
      if (note === null) return;
      action = goal.gate === 'approval' || goal.pendingAction ? 'approve' : 'resume';
      if (action === 'approve' && !window.confirm(goal.pendingQuestion)) return;
    }
    const decision = ['approve', 'reject'].includes(action) ? action : undefined;
    await api(route + '/' + (decision ? 'approve' : action), 'POST', { note, decision, gateId: goal.gateId });
  });
  $('#miniNote').onclick = () => {
    if (!mini() && window.open('/?view=done&mini=1', 'antigravity-mini', 'popup,width=412,height=630')) return;
    if (mini()) delete root.dataset.mini;
    else root.dataset.mini = '1';
    history.replaceState(null, '', mini() ? '/?view=done&mini=1' : '/?view=done');
    render();
  };
  $('#goalWorkspace').onclick = () => {
    if (attached) { attached = null; render(); }
    else changeWorkspace();
  };
  $('#sessionSkydive').onclick = () => {
    toggleSky(true, state.sessions.find(session => session.id === state.activeId));
    showBoard();
    $('#goalPrompt').focus();
  };
  $('#goalSettings').onclick = event => {
    $('#goalDetails').hidden = !$('#goalDetails').hidden;
    event.currentTarget.setAttribute('aria-expanded', !$('#goalDetails').hidden);
  };
  $('#skydiveToggle').onclick = () => toggleSky(!skydive);
  $('#doneView').addEventListener('pointerdown', unlockSound, { once: true });
  $('#skyDoctor').onclick = diagnose;
  $('#safetyMode').onchange = skySettings;
  for (const control of form.querySelectorAll('[data-goal-mode]')) control.onclick = () => setMode(control.dataset.goalMode);
  form.onsubmit = guarded(event => { event.preventDefault(); return submit(false); });
  $('#queueGoal').onclick = guarded(() => submit(true));
  $('#goalPrompt').onkeydown = event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    form.requestSubmit();
  };

  return {
    render,
    init(options) {
      $('#goalHarness').innerHTML = options;
      $('#goalReviewer').insertAdjacentHTML('beforeend', options);
    },
    snapshot(entries) { goals = entries || []; render(); },
    update({ goal, id = goal.id }) {
      const previous = goals.find(item => item.id === id);
      goals = goals.filter(item => item.id !== id);
      if (goal) goals.unshift(goal);
      if (goal?.phase === 'done' && previous && previous.phase !== 'done') checkSound();
      render();
    },
  };
}
