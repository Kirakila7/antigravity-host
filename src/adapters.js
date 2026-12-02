import { spawn } from 'node:child_process';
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

  // Thought / reasoning event
  if (obj.type === 'thought' || obj.type === 'thinking' || obj.thought) {
    return { type: 'thought', text: String(obj.text || obj.delta || obj.thought || ''), conversationId: convId };
  }

  // Tool call event
  if (obj.type === 'tool_use' || obj.type === 'tool_call' || obj.tool_name || obj.toolName) {
    return {
      type: 'tool',
      tool: {
        name: String(obj.tool_name || obj.toolName || obj.name || 'tool'),
        status: String(obj.status || 'running'),
        summary: String(obj.summary || obj.command || '').slice(0, 120),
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

function buildCliCommand(harness, binPath, prompt, session) {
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
    return {
      bin: binPath,
      args: ['-p', prompt, '--output-format', 'text', '--allowedTools', 'Read,Write,Edit,Glob,Grep'],
    };
  }
  if (harness === 'codex') {
    return { bin: binPath, args: ['exec', prompt] };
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

  const spec = buildCliCommand(harness, binPath, prompt, session);
  const child = spawn(spec.bin, spec.args, {
    cwd: session.workspace || process.cwd(),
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

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');

  child.stdout.on('data', chunk => {
    if (harness === 'agy') {
      lineBuf += chunk;
      let idx;
      while ((idx = lineBuf.indexOf('\n')) !== -1) {
        const line = lineBuf.slice(0, idx);
        lineBuf = lineBuf.slice(idx + 1);
        const ev = parseStreamJsonLine(line);
        if (!ev) {
          if (line.trim() && !/^[IE]\d{4}\s/.test(line.trim())) {
            fullText += (fullText ? '\n' : '') + line;
            onDelta(line + '\n');
          }
          continue;
        }
        if (ev.conversationId && !convId) {
          convId = ev.conversationId;
          onMeta({ conversationId: convId });
        }
        if (ev.type === 'thought' && ev.text) {
          fullThoughts += ev.text;
          onThought(ev.text);
        } else if (ev.type === 'tool' && ev.tool) {
          tools.push(ev.tool);
          onTool(ev.tool);
        } else if (ev.type === 'delta' && ev.text) {
          fullText += ev.text;
          onDelta(ev.text);
        } else if (ev.type === 'final' && ev.text && !fullText) {
          fullText = ev.text;
          onDelta(ev.text);
        }
      }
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
      if (lineBuf.trim() && harness === 'agy') {
        const ev = parseStreamJsonLine(lineBuf);
        if (ev?.type === 'delta' && ev.text) { fullText += ev.text; onDelta(ev.text); }
        else if (ev?.type === 'final' && ev.text && !fullText) { fullText = ev.text; onDelta(ev.text); }
      }
      if (aborted) {
        resolve({ ok: false, text: fullText, thoughts: fullThoughts, tools, conversationId: convId, error: '已手动停止运行' });
        return;
      }
      if (code !== 0 && !fullText.trim()) {
        const cleanErr = stderrBuf.trim().split('\n').slice(-4).join('\n') || `${meta.cli} exited with code ${code}`;
        resolve({ ok: false, text: '', thoughts: fullThoughts, tools, conversationId: convId, error: cleanErr.slice(0, 400) });
        return;
      }
      resolve({ ok: true, text: fullText.trim(), thoughts: fullThoughts.trim(), tools, conversationId: convId });
    });
  });

  return {
    abort: () => {
      aborted = true;
      try { child.kill('SIGTERM'); } catch {}
    },
    done,
  };
}

function runDemoStream({ harness, prompt, session, onThought, onTool, onDelta }) {
  const meta = HARNESS_META[harness] || HARNESS_META.agy;
  let aborted = false;
  const timers = [];

  const done = new Promise(resolve => {
    const thought = `[${meta.label} Demo] 分析工作区 ${session.workspace} 与上下文，准备拆解任务…`;
    const tool = { name: harness === 'agy' ? 'inspect_workspace' : `${meta.short.toLowerCase()}_exec`, status: 'done', summary: prompt.slice(0, 60) };
    const chunks = [
      `**${meta.label}** 已收到指令：\n> ${prompt.slice(0, 120)}\n\n`,
      `1. 已定位当前工作区 \`${session.workspace}\`（Effort: \`${session.effort}\` · Mode: \`${session.mode}\`）。\n`,
      `2. 你随时可以在输入框敲 \`#claude\` / \`#codex\` / \`#grok\` 派生并行子会话，或点上方 **Handoff →** 把上下文交给另一位 Agent。\n`,
      `3. 若关闭 \`--demo\` 启动，AntigravityHost 将直接调用你本机已安装的 \`${meta.cli || 'agy'}\` CLI 真实执行。`,
    ];

    timers.push(setTimeout(() => { if (!aborted) onThought(thought); }, 180));
    timers.push(setTimeout(() => { if (!aborted) onTool(tool); }, 420));

    let text = '';
    chunks.forEach((c, idx) => {
      timers.push(setTimeout(() => {
        if (aborted) return;
        text += c;
        onDelta(c);
        if (idx === chunks.length - 1) {
          resolve({ ok: true, text, thoughts: thought, tools: [tool], conversationId: `demo-${Date.now()}` });
        }
      }, 680 + idx * 240));
    });
  });

  return {
    abort: () => {
      aborted = true;
      timers.forEach(clearTimeout);
    },
    done,
  };
}
