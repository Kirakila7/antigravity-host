import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { HostStore } from './store.js';
import { startHarnessRun } from './adapters.js';
import { parseDelegation, buildHandoffPrompt, HARNESS_META } from './delegation.js';
import { discoverHarnesses, discoverAgyEcosystem, inspectGitWorkspace, getLanAddresses } from './discovery.js';
import { callDoneMcpTool } from './done-bridge.js';
import { generateQrSvg } from './qr.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function readBody(req, maxBytes = 512_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function isLoopback(addr = '') {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

export async function createHostServer({
  port = 4173,
  host = '127.0.0.1',
  dataDir,
  workspace = process.cwd(),
  demo = false,
} = {}) {
  const store = new HostStore(dataDir);
  store.ensureWorkspace(workspace);
  // Pre-warm AGY plugin & MCP discovery in the background so first /api/bootstrap is instant
  discoverAgyEcosystem({ maxWaitMs: 0 }).catch(() => {});

  const sseClients = new Set();
  const activeRuns = new Map(); // sessionId -> { abort() }

  function broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try { res.write(payload); } catch { sseClients.delete(res); }
    }
  }

  function executeOnSession(session, promptText, { doneTaskId = '' } = {}) {
    if (activeRuns.has(session.id)) {
      activeRuns.get(session.id).abort();
      activeRuns.delete(session.id);
    }

    const userMsg = store.appendMessage(session.id, { role: 'user', harness: session.harness, content: promptText });
    const assistantMsg = store.appendMessage(session.id, {
      role: 'assistant',
      harness: session.harness,
      content: '',
      thoughts: '',
      tools: [],
      status: 'running',
    });
    store.updateSession(session.id, { status: 'running', ...(doneTaskId ? { doneTaskId } : {}) });
    broadcast('session_updated', { session: store.getSession(session.id), userMsg, assistantMsg });

    const run = startHarnessRun({
      harness: session.harness,
      prompt: promptText,
      session,
      forceDemo: demo,
      onMeta: meta => {
        if (meta.conversationId) {
          store.updateSession(session.id, { externalConversationId: meta.conversationId });
        }
      },
      onThought: text => {
        assistantMsg.thoughts += text;
        broadcast('thought_delta', { sessionId: session.id, messageId: assistantMsg.id, text });
      },
      onTool: tool => {
        assistantMsg.tools.push(tool);
        broadcast('tool_event', { sessionId: session.id, messageId: assistantMsg.id, tool });
      },
      onDelta: text => {
        assistantMsg.content += text;
        broadcast('message_delta', { sessionId: session.id, messageId: assistantMsg.id, text });
      },
    });

    activeRuns.set(session.id, run);

    run.done.then(async res => {
      activeRuns.delete(session.id);
      assistantMsg.status = res.ok ? 'done' : 'error';
      if (res.text && !assistantMsg.content) assistantMsg.content = res.text;
      if (!res.ok && res.error) {
        assistantMsg.content = (assistantMsg.content ? assistantMsg.content + '\n\n' : '') + `⚠️ ${res.error}`;
      }
      store.updateSession(session.id, {
        status: res.ok ? 'idle' : 'error',
        ...(res.conversationId ? { externalConversationId: res.conversationId } : {}),
      });
      broadcast('session_done', { session: store.getSession(session.id), ok: res.ok, error: res.error || '' });

      // Auto-check back in D-one Agent via MCP if this session originated from a D-one task!
      const linkedTaskId = doneTaskId || session.doneTaskId;
      if (res.ok && linkedTaskId) {
        const cleanSummary = (assistantMsg.content || '').replace(/[#>*`\n]+/g, ' ').trim().slice(0, 60) || 'AntigravityHost 已完成 ✓';
        const subnote = (assistantMsg.content || '').slice(0, 420);
        await callDoneMcpTool(
          'done_complete_task',
          {
            task_id: linkedTaskId,
            agent_name: `AntigravityHost (${HARNESS_META[session.harness]?.short || session.harness})`,
            summary: cleanSummary,
            subnotes: subnote ? [subnote] : [],
          },
          store.state.doneBridge,
        );
        broadcast('done_synced', { taskId: linkedTaskId, sessionId: session.id });
      }
    });

    return { userMsg, assistantMsg };
  }

  function sendJson(res, status, obj) {
    const raw = Buffer.from(JSON.stringify(obj), 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': raw.length,
      'Cache-Control': 'no-store',
    });
    res.end(raw);
  }

  function authOk(req, urlObj) {
    // Local loopback browser requests are trusted; LAN / remote clients MUST provide the pairing token.
    if (isLoopback(req.socket.remoteAddress)) return true;
    const expected = store.state.token;
    const auth = req.headers.authorization || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const queryToken = urlObj.searchParams.get('token') || '';
    const candidate = bearer || queryToken;
    if (!candidate || candidate.length !== expected.length) return false;
    return crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(expected));
  }

  let boundPort = port;

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = urlObj.pathname;

    // Health check (always accessible on local/LAN for status indicators)
    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, service: 'antigravity-host', version: '0.1.0', demo });
    }

    // Protect all API routes for non-loopback clients
    if (pathname.startsWith('/api/') && !authOk(req, urlObj)) {
      return sendJson(res, 401, { error: 'Unauthorized: missing or invalid AntigravityHost pairing token.' });
    }

    // SSE stream
    if (req.method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    // Bootstrap payload
    if (req.method === 'GET' && pathname === '/api/bootstrap') {
      const [harnesses, agy, git] = await Promise.all([
        discoverHarnesses(),
        discoverAgyEcosystem(),
        inspectGitWorkspace(store.state.activeWorkspace),
      ]);
      const lanIps = getLanAddresses();
      const lanUrl = lanIps.length
        ? `http://${lanIps[0]}:${boundPort}/?token=${encodeURIComponent(store.state.token)}`
        : `http://127.0.0.1:${boundPort}/`;
      const qrSvg = generateQrSvg(lanUrl);
      return sendJson(res, 200, {
        version: '0.1.0',
        demo,
        hostMode: host === '0.0.0.0' ? 'lan' : 'local',
        port: boundPort,
        localUrl: `http://127.0.0.1:${boundPort}/`,
        lanUrl,
        lanIps,
        token: store.state.token,
        qrSvg,
        harnesses,
        agy,
        git,
        workspaces: store.state.workspaces,
        activeWorkspace: store.state.activeWorkspace,
        sessions: store.listSessions(),
      });
    }

    // Git inspect
    if (req.method === 'GET' && pathname === '/api/git') {
      const ws = urlObj.searchParams.get('workspace') || store.state.activeWorkspace;
      return sendJson(res, 200, await inspectGitWorkspace(ws));
    }

    // Workspace switch/add
    if (req.method === 'POST' && pathname === '/api/workspaces') {
      try {
        const body = await readBody(req);
        const dir = String(body.path || '').trim();
        if (!dir || !fs.existsSync(dir)) return sendJson(res, 400, { error: '目录不存在' });
        const clean = store.ensureWorkspace(dir);
        const git = await inspectGitWorkspace(clean);
        return sendJson(res, 200, { activeWorkspace: clean, workspaces: store.state.workspaces, git });
      } catch (e) {
        return sendJson(res, 400, { error: e.message });
      }
    }

    // Create session
    if (req.method === 'POST' && pathname === '/api/sessions') {
      try {
        const body = await readBody(req);
        const s = store.createSession(body);
        broadcast('session_created', { session: s });
        return sendJson(res, 201, { session: s });
      } catch (e) {
        return sendJson(res, 400, { error: e.message });
      }
    }

    // Send prompt (with `#claude` / `#codex` / `#grok` parallel child delegation!)
    const promptMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/prompt$/);
    if (req.method === 'POST' && promptMatch) {
      try {
        const session = store.getSession(promptMatch[1]);
        if (!session) return sendJson(res, 404, { error: 'Session not found' });
        const body = await readBody(req);
        const text = String(body.prompt || '').trim();
        if (!text) return sendJson(res, 400, { error: 'Prompt is empty' });

        // Update session tuning if provided
        const patch = {};
        if (typeof body.model === 'string') patch.model = body.model;
        if (typeof body.effort === 'string') patch.effort = body.effort;
        if (typeof body.mode === 'string') patch.mode = body.mode;
        if (typeof body.sandbox === 'boolean') patch.sandbox = body.sandbox;
        if (Object.keys(patch).length) store.updateSession(session.id, patch);

        const parsed = parseDelegation(text);
        if (parsed.isDelegation) {
          // Record delegation notice on parent session and spawn parallel child session(s)
          store.appendMessage(session.id, {
            role: 'user',
            harness: session.harness,
            content: text,
          });
          const spawned = [];
          for (const target of parsed.targets) {
            const child = store.createSession({
              title: `#${target} ${parsed.cleanPrompt.slice(0, 34)}`,
              harness: target,
              workspace: session.workspace,
              parentId: session.id,
              effort: session.effort,
              mode: session.mode,
              sandbox: session.sandbox,
            });
            broadcast('session_created', { session: child });
            executeOnSession(child, parsed.cleanPrompt);
            spawned.push(child);
          }
          store.appendMessage(session.id, {
            role: 'assistant',
            harness: session.harness,
            content: `已并行派生 ${spawned.length} 个子会话：${spawned.map(c => `**${HARNESS_META[c.harness]?.label || c.harness}**`).join('、')}，可在左侧会话树实时查看进度。`,
          });
          broadcast('session_updated', { session: store.getSession(session.id) });
          return sendJson(res, 200, { delegated: true, children: spawned });
        }

        const out = executeOnSession(session, text);
        return sendJson(res, 200, { delegated: false, session: store.getSession(session.id), ...out });
      } catch (e) {
        return sendJson(res, 400, { error: e.message });
      }
    }

    // Cross-Harness Handoff
    const handoffMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/handoff$/);
    if (req.method === 'POST' && handoffMatch) {
      try {
        const source = store.getSession(handoffMatch[1]);
        if (!source) return sendJson(res, 404, { error: 'Source session not found' });
        const body = await readBody(req);
        const targetHarness = String(body.targetHarness || 'claude');
        if (!HARNESS_META[targetHarness]) return sendJson(res, 400, { error: 'Unknown target harness' });
        const handoffPrompt = buildHandoffPrompt(source, targetHarness, String(body.note || ''));
        const child = store.createSession({
          title: `Handoff → ${HARNESS_META[targetHarness].short}: ${source.title.slice(0, 26)}`,
          harness: targetHarness,
          workspace: source.workspace,
          parentId: source.parentId || source.id,
          handoffFrom: source.id,
          effort: source.effort,
          mode: source.mode,
          sandbox: source.sandbox,
        });
        broadcast('session_created', { session: child });
        executeOnSession(child, handoffPrompt);
        return sendJson(res, 201, { session: child });
      } catch (e) {
        return sendJson(res, 400, { error: e.message });
      }
    }

    // Stop active session run
    const stopMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/stop$/);
    if (req.method === 'POST' && stopMatch) {
      const sid = stopMatch[1];
      if (activeRuns.has(sid)) {
        activeRuns.get(sid).abort();
        activeRuns.delete(sid);
      }
      const s = store.updateSession(sid, { status: 'idle' });
      broadcast('session_updated', { session: s });
      return sendJson(res, 200, { ok: true });
    }

    // Delete session
    const delMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
    if (req.method === 'DELETE' && delMatch) {
      const sid = delMatch[1];
      if (activeRuns.has(sid)) {
        activeRuns.get(sid).abort();
        activeRuns.delete(sid);
      }
      const ok = store.deleteSession(sid);
      broadcast('session_deleted', { id: sid });
      return sendJson(res, ok ? 200 : 404, { ok });
    }

    // Native D-one Agent MCP Bridge endpoints
    if (req.method === 'GET' && pathname === '/api/done/tasks') {
      const resMcp = await callDoneMcpTool('done_list_tasks', { include_done: true }, store.state.doneBridge);
      return sendJson(res, 200, resMcp);
    }

    if (req.method === 'POST' && pathname === '/api/done/run') {
      try {
        const body = await readBody(req);
        const taskId = String(body.taskId || '');
        const taskText = String(body.text || '').trim();
        const harness = HARNESS_META[body.harness] ? body.harness : 'agy';
        if (!taskId || !taskText) return sendJson(res, 400, { error: 'taskId and text required' });

        await callDoneMcpTool(
          'done_claim_task',
          { task_id: taskId, agent_name: `AntigravityHost (${HARNESS_META[harness].short})`, progress: 'AntigravityHost 正在处理…' },
          store.state.doneBridge,
        );

        const s = store.createSession({
          title: `D-one: ${taskText.slice(0, 34)}`,
          harness,
          workspace: store.state.activeWorkspace,
          doneTaskId: taskId,
        });
        broadcast('session_created', { session: s });
        executeOnSession(s, taskText, { doneTaskId: taskId });
        return sendJson(res, 201, { session: s });
      } catch (e) {
        return sendJson(res, 400, { error: e.message });
      }
    }

    // Static assets (index.html, app.css, app.js, manifest.json)
    const rel = pathname === '/' ? '/index.html' : pathname;
    const safePath = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
    const full = path.join(PUBLIC_DIR, safePath);
    if (!full.startsWith(PUBLIC_DIR) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      return sendJson(res, 404, { error: 'Not found' });
    }
    const ext = path.extname(full);
    const data = fs.readFileSync(full);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      boundPort = server.address().port;
      resolve();
    });
  });

  return {
    server,
    store,
    port: boundPort,
    host,
    token: store.state.token,
    close: () => {
      for (const run of activeRuns.values()) run.abort();
      activeRuns.clear();
      for (const client of sseClients) { try { client.end(); } catch {} }
      sseClients.clear();
      return new Promise(resolve => server.close(() => resolve()));
    },
  };
}
