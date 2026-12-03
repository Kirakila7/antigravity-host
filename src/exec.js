import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const presets = new Map([
  ['npm test', ['> node --test', '✔ workspace loads', '✔ session round trip', '2 tests passed (simulated)']],
  ['git status', ['On branch demo/main', 'Your branch is up to date.', 'nothing to commit, working tree clean']],
  ['git log -n 5', ['e71d2c9 Add approval cards', 'ae1c406 Compare agent responses', '0ab35d2 Track workspace files',
    '794f535 Add session history', 'd38ac14 Start demo workspace']],
]);

// Each invocation is a single non-interactive command; no shared shell or stdin.
export function createExecManager({ demo = false, timeoutMs = 60_000, maxBytes = 256 * 1024 } = {}) {
  const active = new Map();
  let closing = false;

  function start(workspace, command, emit) {
    if (typeof command !== 'string' || !command.trim() || command.includes('\0') || Buffer.byteLength(command) > 4096) {
      throw new Error('Enter a command of up to 4096 UTF-8 bytes.');
    }
    if (closing || active.size >= 4) throw Object.assign(new Error('The terminal is busy.'), { status: 409 });
    const id = randomUUID();
    let child, timer, escalation, tick, reason, bytes = 0, resolveDone;
    const done = new Promise(resolve => { resolveDone = resolve; });
    const windows = process.platform === 'win32';
    const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };

    function finish(exitCode, signal = null) {
      if (!active.delete(id)) return;
      clearTimeout(timer);
      clearTimeout(escalation);
      clearInterval(tick);
      emit('exec_done', { id, exitCode, signal, reason: reason || (exitCode === 0 ? 'completed' : 'failed') });
      resolveDone();
    }
    function killGroup(signal) {
      if (!child?.pid) return;
      if (windows) {
        // taskkill /T includes children of cmd.exe (e.g. npm and its test runner).
        const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
        spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
          .on('error', () => child.kill());
      } else {
        try { process.kill(-child.pid, signal); } catch (err) { if (err.code !== 'ESRCH') child.kill(signal); }
      }
    }
    function stop(why = 'stopped') {
      if (reason || !active.has(id)) return;
      reason = why;
      if (!child) return finish(null);
      killGroup('SIGTERM');
      // The shell may exit before a descendant that inherited a pipe.
      escalation = setTimeout(() => {
        killGroup('SIGKILL');
        child.stdout.destroy();
        child.stderr.destroy();
      }, 500);
    }
    function output(stream, buffer) {
      if (reason) return;
      const size = Math.min(maxBytes - bytes, buffer.length);
      bytes += size;
      const text = decoders[stream].decode(buffer.subarray(0, size), { stream: true });
      if (text) emit('exec_output', { id, stream, text });
      if (size < buffer.length) stop('output_limit');
    }

    // Demo input is only a Map lookup. Even unknown commands have no process,
    // filesystem or shell access, and share the real runner's stop/limit events.
    if (!demo) {
      child = spawn(command, { shell: true, cwd: workspace, detached: !windows,
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      for (const stream of ['stdout', 'stderr']) {
        child[stream].on('data', chunk => output(stream, chunk));
        child[stream].on('end', () => {
          const tail = decoders[stream].decode();
          if (tail && !reason) emit('exec_output', { id, stream, text: tail });
        });
      }
      child.on('error', err => output('stderr', Buffer.from(err.message)));
      child.on('close', (code, signal) => {
        // Reap any remaining members even if the shell closed its pipes early.
        if (!windows) killGroup('SIGKILL');
        finish(code, signal);
      });
    }
    active.set(id, { workspace, stop, done });
    timer = setTimeout(() => stop('timeout'), timeoutMs);
    emit('exec_started', { id, workspace, command, demo });
    if (demo) {
      const lines = ['[AntigravityHost demo]', ...(presets.get(command.trim()) ||
        ['Custom command received. Only the live host executes shell commands.'])];
      let line = 0;
      tick = setInterval(() => {
        if (line < lines.length) output('stdout', Buffer.from(lines[line++] + '\n'));
        else finish(0);
      }, 110);
    }
    return id;
  }

  return {
    start,
    uses: workspace => [...active.values()].some(run => run.workspace === workspace),
    stop(id) {
      const run = active.get(id);
      run?.stop();
      return Boolean(run);
    },
    close() {
      closing = true;
      return Promise.all([...active.values()].map(run => { run.stop(); return run.done; }));
    },
  };
}
