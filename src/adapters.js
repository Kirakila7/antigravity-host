import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { buildSearchPath, whichSync } from './discovery.js';
import { HARNESS_META } from './delegation.js';

/**
 * Parse one NDJSON event line from `agy --output-format stream-json` or `claude --output-format stream-json`.
 * Returns normalized `{ type: 'delta'|'thought'|'tool'|'meta', text?, tool?, conversationId? }` or null.
 */
export function parseStreamJsonLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed.startsWith('{')) return null;
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;

  const convId = obj.conversation_id || obj.conversationId || obj.session_id || obj.sessionId || '';
  if (obj.event === 'step_update' && obj.step_update) {
    const step = obj.step_update;
    const conversationId = step.conversation_id || convId;
    if (step.step_type === 'tool') {
      const info = step.tool_info || {};
      const params = info.parameters || {};
      return { type: 'tool', conversationId, tool: {
        id: String(step.step_index), name: step.tool_name || info.name || 'tool',
        status: info.error ? 'error' : step.state === 'DONE' ? 'done' : 'running',
        summary: String(info.error?.message || params.TargetFile || params.AbsolutePath || params.CommandLine || '').slice(0, 160),
        durationMs: Number.isFinite(step.duration_seconds) ? Math.round(step.duration_seconds * 1000) : null,
      }};
    }
    if (step.text_delta && step.step_type === 'agent_response') return { type: 'delta', conversationId, text: step.text_delta };
    if (step.text_delta && ['thought', 'thinking', 'reasoning'].includes(step.step_type)) return { type: 'thought', conversationId, text: step.text_delta };
    return { type: 'meta', conversationId };
  }
  if (obj.event === 'result' && obj.result) {
    const result = obj.result;
    return { type: 'final', conversationId: result.conversation_id || convId, text: result.response || '',
      error: result.status === 'ERROR' ? String(result.error || 'Agent run failed') : '' };
  }

  // Thought / reasoning event
  if (obj.type === 'thought' || obj.type === 'thinking' || obj.thought) {
    return { type: 'thought', text: String(obj.text || obj.delta || obj.thought || ''), conversationId: convId };
  }

  // Tool call event
  if (obj.type === 'tool_use' || obj.type === 'tool_call' || obj.tool_name || obj.toolName) {
    return {
      type: 'tool',
      tool: {
        id: obj.tool_id || obj.tool_use_id || obj.id,
        name: String(obj.tool_name || obj.toolName || obj.name || 'tool'),
        status: String(obj.status || 'running'),
        summary: String(obj.summary || obj.command || '').slice(0, 120),
        durationMs: obj.durationMs ?? obj.duration_ms ?? null,
      },
      conversationId: convId,
    };
  }

  // Claude stream-json assistant content block
  if (obj.type === 'assistant' && obj.message && Array.isArray(obj.message.content)) {
    const texts = [];
    for (const blk of obj.message.content) {
      if (blk?.type === 'text' && blk.text) texts.push(blk.text);
    }
    if (texts.length) return { type: 'delta', text: texts.join(''), conversationId: convId };
  }

  // Final result object
  if (obj.type === 'result' && typeof obj.result === 'string') {
    return { type: 'final', text: obj.result, conversationId: convId };
  }

  // Generic text delta
  const delta = obj.delta?.text ?? obj.delta ?? obj.text ?? obj.content;
  if (typeof delta === 'string' && delta.length) {
    return { type: 'delta', text: delta, conversationId: convId };
  }

  if (convId) return { type: 'meta', conversationId: convId };
  return null;
}

// Each native record may carry several content blocks. Keep tool results keyed
// to their starts and never render a provider's JSON envelope as answer text.
export function harnessEvents(harness, line) {
  if (harness === 'agy') {
    const event = parseStreamJsonLine(line);
    return event ? [event] : null;
  }
  let record;
  try { record = JSON.parse(line); } catch { return null; }
  if (!record) return [];
  if (harness === 'claude') {
    const events = record.session_id ? [{ type: 'meta', conversationId: record.session_id }] : [];
    for (const block of Array.isArray(record.message?.content) ? record.message.content : []) {
      if (!block) continue;
      if (record.type === 'assistant' && block.type === 'text' && block.text) events.push({ type: 'delta', text: block.text });
      if (record.type === 'assistant' && block.type === 'thinking' && block.thinking) events.push({ type: 'thought', text: block.thinking });
      if (block.type === 'tool_use') {
        const input = block.input || {};
        events.push({ type: 'tool', tool: { id: block.id, name: block.name, status: 'running',
          summary: String(input.file_path || input.command || input.pattern || '').slice(0, 160) } });
      }
      if (block.type === 'tool_result') events.push({ type: 'tool', tool: { id: block.tool_use_id, status: block.is_error ? 'error' : 'done' } });
    }
    if (record.type === 'result') events.push({ type: 'final', text: record.result || '', error: record.is_error ? record.result || 'Claude run failed' : '' });
    return events;
  }
  if (record.type === 'thread.started') return [{ type: 'meta', conversationId: record.thread_id }];
  if (record.type === 'turn.failed') return [{ type: 'final', text: '', error: record.error?.message || 'Codex run failed' }];
  const item = record.item;
  if (!item || !['item.started', 'item.updated', 'item.completed'].includes(record.type)) return [];
  const done = record.type === 'item.completed';
  if (item.type === 'agent_message' || item.type === 'reasoning') {
    return done && item.text ? [{ type: item.type === 'reasoning' ? 'thought' : 'delta', text: item.text }] : [];
  }
  const summary = item.command || item.tool || item.query || (Array.isArray(item.changes) ? item.changes.map(c => c?.path).join(', ') : '');
  return [{ type: 'tool', tool: { id: item.id, name: item.type, summary: String(summary).slice(0, 160),
    status: item.status === 'failed' || item.exit_code > 0 ? 'error' : done ? 'done' : 'running' } }];
}

export function buildCliCommand(harness, binPath, prompt, session) {
  if (session.planner) {
    if (harness === 'claude') return { bin: binPath, args: ['-p', prompt, '--tools', '', '--strict-mcp-config', '--verbose', '--output-format', 'stream-json'] };
    if (harness === 'codex') return { bin: binPath, args: ['exec', '--json', '--sandbox', 'read-only', '-c', 'features.shell_tool=false', '-c', 'mcp_servers={}', '--', prompt] };
    throw new Error('Choose Codex or Claude for GUI planning, or enter a direct Skydive command.');
  }
  if (harness === 'agy') {
    const args = ['--print', '--output-format', 'stream-json'];
    if (session.externalConversationId) {
      args.push('--conversation', session.externalConversationId);
    }
    if (session.model) args.push('--model', session.model);
    if (session.effort) args.push('--effort', session.effort);
    if (session.mode) args.push('--mode', session.mode);
    if (session.sandbox) args.push('--sandbox');
    args.push(prompt);
    return { bin: binPath, args };
  }
  if (harness === 'claude') {
    const planning = session.mode === 'plan';
    return {
      bin: binPath,
      args: ['-p', prompt, '--verbose', '--output-format', 'stream-json',
        ...(planning || session.mode === 'accept-edits' ? ['--permission-mode', planning ? 'plan' : 'acceptEdits'] : []),
        '--allowedTools', planning ? 'Read,Glob,Grep' : 'Read,Write,Edit,Glob,Grep'],
    };
  }
  if (harness === 'codex') {
    const sandbox = session.mode === 'plan' ? 'read-only' : session.mode === 'accept-edits' ? 'workspace-write' : null;
    const effort = session.effort === 'persistent' || session.mode === 'persistent' ? ['-c', 'model_reasoning_effort=persistent'] : [];
    return { bin: binPath, args: ['exec', '--json', ...effort, ...(sandbox ? ['--sandbox', sandbox] : []), '--', prompt] };
  }
  if (harness === 'gemini') {
    return { bin: binPath, args: ['-p', prompt] };
  }
  if (harness === 'grok') {
    return { bin: binPath, args: ['--no-auto-update', '-p', prompt] };
  }
  if (harness === 'muse') {
    return { bin: binPath, args: ['-p', prompt] };
  }
  if (harness === 'dsh') {
    return { bin: binPath, args: ['run', prompt] };
  }
  return null;
}

/**
 * Run a prompt on the requested harness, streaming events through callbacks.
 * Returns `{ abort(), done: Promise<{ ok, text, thoughts, tools, conversationId, error? }> }`.
 */
export function startHarnessRun({
  harness,
  prompt,
  session,
  forceDemo = false,
  onThought = () => {},
  onTool = () => {},
  onDelta = () => {},
  onMeta = () => {},
}) {
  const meta = HARNESS_META[harness] || HARNESS_META.agy;
  const binPath = !forceDemo && meta.cli ? whichSync(meta.cli) : null;

  if (forceDemo || harness === 'demo') {
    return runDemoStream({ harness, prompt, session, onThought, onTool, onDelta });
  }

  if (!binPath) {
    return {
      abort: () => {},
      done: Promise.resolve({
        ok: false,
        text: '',
        thoughts: '',
        tools: [],
        conversationId: '',
        error: `本机未检测到 ${meta.label} (${meta.cli}) CLI。可先安装该 CLI，或切换到内置 Demo 模式体验完整流式编排。`,
      }),
    };
  }

  if (!session.planner && !session.review && session.mode === 'plan' && !['agy', 'claude'].includes(harness)) {
    prompt = 'Plan this task. Return the proposed steps and wait for approval before making changes.\n\n' + prompt;
  }
  const spec = buildCliCommand(harness, binPath, prompt, session);
  const child = spawn(spec.bin, spec.args, {
    cwd: session.workspace || process.cwd(),
    detached: process.platform !== 'win32',
    env: { ...process.env, PATH: buildSearchPath(), FORCE_COLOR: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let fullText = '';
  let fullThoughts = '';
  const tools = [];
  let convId = session.externalConversationId || '';
  let stderrBuf = '';
  let lineBuf = '';
  let aborted = false;
  let resultError = '';

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');

  const structured = ['agy', 'claude', 'codex'].includes(harness);
  function acceptEvent(ev) {
    if (ev.conversationId && ev.conversationId !== convId) {
      convId = ev.conversationId;
      onMeta({ conversationId: convId });
    }
    if (ev.error) resultError = ev.error;
    if (ev.type === 'thought') { fullThoughts += ev.text; onThought(ev.text); }
    else if (ev.type === 'tool') { tools.push(ev.tool); onTool(ev.tool); }
    else if (ev.type === 'delta' || (ev.type === 'final' && !fullText)) {
      fullText += ev.text;
      onDelta(ev.text);
    }
  }

  function acceptLine(line) {
    const events = harnessEvents(harness, line);
    if (events) events.forEach(acceptEvent);
    else if (line.trim() && !/^[IE]\d{4}\s/.test(line.trim())) acceptEvent({ type: 'delta', text: line + '\n' });
  }

  child.stdout.on('data', chunk => {
    if (structured) {
      const lines = (lineBuf + chunk).split('\n');
      lineBuf = lines.pop();
      for (const line of lines) acceptLine(line);
    } else {
      fullText += chunk;
      onDelta(chunk);
    }
  });

  child.stderr.on('data', chunk => {
    stderrBuf += chunk;
    if (stderrBuf.length > 6000) stderrBuf = stderrBuf.slice(-6000);
  });

  const done = new Promise(resolve => {
    child.on('error', err => {
      resolve({ ok: false, text: fullText, thoughts: fullThoughts, tools, conversationId: convId, error: err.message });
    });
    child.on('close', code => {
      if (lineBuf.trim() && structured) acceptLine(lineBuf);
      if (aborted) {
        resolve({ ok: false, text: fullText, thoughts: fullThoughts, tools, conversationId: convId, error: '已手动停止运行' });
        return;
      }
      if (code !== 0 || resultError) {
        const cleanErr = resultError || stderrBuf.trim().split('\n').slice(-4).join('\n') || `${meta.cli} exited with code ${code}`;
        resolve({ ok: false, text: fullText, thoughts: fullThoughts, tools, conversationId: convId, error: cleanErr.slice(0, 400) });
        return;
      }
      resolve({ ok: true, text: fullText.trim(), thoughts: fullThoughts.trim(), tools, conversationId: convId });
    });
  });

  return {
    abort: () => {
      if (aborted || !child.pid || child.exitCode !== null) return;
      aborted = true;
      if (process.platform === 'win32') return child.kill();
      const terminate = signal => {
        try { process.kill(-child.pid, signal); } catch (error) { if (error.code !== 'ESRCH') child.kill(signal); }
      };
      terminate('SIGTERM');
      const escalation = setTimeout(() => terminate('SIGKILL'), 500);
      child.once('close', () => { clearTimeout(escalation); terminate('SIGKILL'); });
    },
    done,
  };
}

function runDemoStream({ harness, prompt, session, onThought, onTool, onDelta }) {
  const planning = session.mode === 'plan';
  const controller = new AbortController();
  const wait = ms => delay(ms, undefined, { signal: controller.signal });
  const conversationId = session.externalConversationId || 'demo-' + session.id;
  const done = (async () => {
    const profile = {
      claude: {
        thoughts: 'Reviewing the migration boundary and checking which saved fields must survive.',
        plan: '1. Inspect an older session.\n2. Preserve existing values during migration.\n3. Review the restored transcript.',
        summary: 'Existing flags take precedence over new defaults, so pinned conversations stay pinned.',
      },
      codex: {
        thoughts: 'Starting with a failing round-trip check for a saved session that predates unread flags.',
        plan: '1. Load a minimal legacy fixture.\n2. Assert default flags.\n3. Save and reopen the session.',
        summary: 'A round-trip test covers both missing flags and explicit values.',
      },
    }[harness];
    const request = session.messages.at(-2);
    const readme = !planning && request?.content.startsWith('/review ') &&
      request.attachments?.find(file => file.path === 'README.md' && file.source !== 'local');
    const thoughts = readme ? 'Reading the attached README and checking its setup examples.'
      : profile?.thoughts || 'Checking the session schema, tracing its update path, and preparing a regression check.';
    const tools = [];
    let text = '';
    try {
      await wait(80);
      onThought(thoughts);
      await wait(420);
      for (const [name, summary, ms] of [
        ['read_file', readme ? readme.path : 'src/store.js', 180],
        ...(planning || readme ? [] : [
          ['edit_file', 'src/store.js · session defaults', 260],
          ['run_tests', 'node --test test/host.test.mjs', 330],
        ]),
      ]) {
        const tool = { id: name, name, summary, status: 'running' };
        onTool(tool);
        const start = Date.now();
        await wait(ms);
        const result = { ...tool, status: 'done', durationMs: Date.now() - start };
        tools.push(result);
        onTool(result);
      }
      const subject = (request?.content || prompt).split('\n')[0].slice(0, 100);
      const chunks = readme ? [
        '## README review\n',
        'The attached ' + (readme.truncated ? 'excerpt' : 'file') + ' contains ' +
          (readme.content.match(/^#{1,6}\s+\S/gm)?.length || 0) + ' Markdown headings.\n\n',
        /^```/m.test(readme.content)
          ? 'A fenced example is present. Check that a new contributor can run it from a clean checkout and recognize the expected result.'
          : 'Add a short, copyable getting-started example with its expected output.',
      ] : [
        `Demo walkthrough for “${subject}”.\n\n`,
        '## Implementation plan\n' + (profile?.plan || '1. Read the saved session and keep existing fields.\n2. Add defaults for pin and unread state.\n3. Check the load and save round trip.') + '\n\n',
        ...(planning ? [] : [
          '## Code summary\n' + (profile?.summary || 'The session loader fills in missing flags before restoring saved values.') + '\n\n',
          '```js\nconst restoreSession = saved => ({\n  pinned: false,\n  unread: false,\n  ...saved,\n});\n```',
        ]),
      ];
      for (const chunk of chunks) {
        await wait(110);
        text += chunk;
        onDelta(chunk);
      }
      return { ok: true, text, thoughts, tools, conversationId };
    } catch (err) {
      if (!controller.signal.aborted) throw err;
      return { ok: false, stopped: true, text, thoughts, tools, conversationId, error: 'Run stopped.' };
    }
  })();
  return { abort: () => controller.abort(), done };
}
