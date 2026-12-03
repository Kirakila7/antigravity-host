import { $, api, copyText, guarded, hostResponse } from './ui.js';
import { tr } from './i18n.js';

// Each frame is emitted by this host as one event line and one JSON data
// line. Network chunks may split anywhere, even inside a UTF-8 character.
export async function readExecStream(response, receive) {
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let pending = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let end;
      while ((end = pending.indexOf('\n\n')) !== -1) {
        const [event, data] = pending.slice(0, end).split('\n');
        pending = pending.slice(end + 2);
        receive(event.slice(7), JSON.parse(data.slice(6)));
      }
    }
  } finally { await reader.cancel(); reader.releaseLock(); }
}

export function createTerminal(state, workspace) {
  const panel = $('#terminalDrawer'), command = $('#terminalCommand'), output = $('#terminalOutput');
  const toggle = $('#terminalBtn'), stop = $('#terminalStop');
  let running = false, id, cwd, status, exitCode;

  function paint() {
    const target = running ? cwd : workspace();
    if (!running && cwd !== target) { output.replaceChildren(); status = null; cwd = target; }
    $('#terminalCwd').textContent = $('#terminalCwd').title = target || '—';
    const label = status ? tr(status, { code: exitCode ?? '—' }) : tr('Ready');
    $('#terminalStatus').textContent = state.demo ? tr('Demo simulator') + ' · ' + label : label;
    toggle.classList.toggle('has-run', running);
    stop.disabled = !id || status === 'Stopping…';
    $('#terminalClear').disabled = $('#terminalCopy').disabled = !output.hasChildNodes();
    $('#terminalForm button').disabled = running || !command.value.trim() || !state.boot;
    for (const btn of panel.querySelectorAll('[data-command]')) btn.disabled = running || !state.boot;
  }
  function append(text, stream) {
    const follow = output.scrollHeight - output.scrollTop - output.clientHeight < 24;
    let span = output.lastElementChild;
    if (!span || span.className !== stream) {
      span = document.createElement('span');
      span.className = stream;
      output.append(span);
    }
    if (span.lastChild) span.lastChild.appendData(text);
    else span.textContent = text;
    $('#terminalClear').disabled = $('#terminalCopy').disabled = false;
    if (follow) output.scrollTop = output.scrollHeight;
  }
  async function run(value) {
    if (running || !value.trim() || !state.boot) return;
    cwd = workspace();
    running = true;
    status = 'Starting…';
    output.replaceChildren();
    append('$ ' + value + '\n', 'command-line');
    paint();
    let finished = false;
    try {
      const response = await hostResponse('/api/exec', 'POST', { workspace: cwd, command: value }, 'text/event-stream');
      await readExecStream(response, (event, data) => {
        if (event === 'exec_started') { id = data.id; status = 'Running'; paint(); }
        if (event === 'exec_output') append(data.text, data.stream);
        if (event === 'exec_done') {
          finished = true;
          exitCode = data.exitCode;
          status = { stopped: 'Stopped', timeout: 'Timed out', output_limit: 'Output limit reached' }[data.reason] || 'Exit {code}';
        }
      });
    } catch (err) { append(err.message + '\n', 'stderr'); }
    finally {
      if (!finished) status = 'Stream interrupted';
      running = false;
      id = null;
      paint();
    }
  }
  function setOpen(open) {
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    paint();
    (open ? command : toggle).focus({ preventScroll: true });
  }
  toggle.onclick = () => setOpen(panel.hidden);
  $('#terminalClose').onclick = () => setOpen(false);
  $('#terminalForm').onsubmit = e => { e.preventDefault(); void run(command.value); };
  panel.querySelector('.terminal-presets').onclick = e => {
    const btn = e.target.closest('[data-command]');
    if (btn && !btn.disabled) { command.value = btn.dataset.command; void run(command.value); }
  };
  command.oninput = paint;
  stop.onclick = guarded(async () => {
    const target = id;
    if (!target) return;
    status = 'Stopping…'; paint();
    try { await api('/api/exec/' + target + '/stop', 'POST', {}); }
    catch (err) {
      if (id === target) { status = 'Running'; paint(); throw err; }
    }
  });
  $('#terminalClear').onclick = () => { output.replaceChildren(); paint(); };
  $('#terminalCopy').onclick = guarded(() => copyText(output.textContent));
  return { paint, toggle: () => setOpen(panel.hidden), close: () => setOpen(false) };
}
