import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { HostStore } from './store.js';
import { createRunManager } from './runs.js';
import { createExecManager } from './exec.js';
import { createPersistentEngine } from './persistent.js';
import { createSkydive, describeAction, normalizeAction } from './skydive.js';
import { GitWorktrees, demoCheckout, hasCommit, readGitDiff, resolveGitMember } from './git.js';
import { captureAttachments, listWorkspaceFiles, readWorkspaceFile } from './files.js';
import { arenaTargets, continuationPrompt, parseDelegation, buildHandoffPrompt, HARNESS_META } from './delegation.js';
import { exportTranscript, forkMessages, resultMessage } from './transcript.js';
import { discoverHarnesses, discoverAgyEcosystem, inspectGitWorkspace, getLanAddresses } from './discovery.js';
import { callDoneMcpTool } from './done-bridge.js';
import { generateQrSvg } from './qr.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const VERSION = '1.0.0';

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
  store.recoverInterruptedRuns();
  store.ensureWorkspace(workspace);
  // Warm discovery before binding; the UI can paint using the local configuration.
  discoverAgyEcosystem({ maxWaitMs: 0 }).catch(() => {});

  const sseClients = new Set();
  const claimingTasks = new Set();

  function broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try { res.write(payload); } catch { sseClients.delete(res); }
    }
  }

  const { active: activeRuns, execute: executeOnSession } = createRunManager(store, broadcast, demo);
  const terminal = createExecManager({ demo });
  const skydive = createSkydive({ demo });
  const trees = new GitWorktrees(store.dataDir);
  const preparing = new Set(), reservedTrees = new Set(), removing = new Set();
  const conflict = message => Object.assign(new Error(message), { status: 409 });

  function checkIsolation(value) {
    if (value !== undefined && typeof value !== 'boolean') throw new Error('isolatedWorktree must be a boolean.');
    return value === true;
  }
  function usesCheckout(session, target) {
    let cwd;
    try { cwd = fs.realpathSync(session.workspace); } catch { cwd = path.resolve(session.workspace); }
    const relative = path.relative(target, cwd);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  }
  async function checkCheckout(session) {
    if ([...removing].some(target => usesCheckout(session, target)) || session.worktree?.released ||
        (session.worktree && !fs.existsSync(path.join(session.workspace, '.git')))) {
      throw conflict('This worktree is unavailable. Start a new session in the source project.');
    }
    if (session.worktree) await trees.ownedCheckout(session.workspace, session.worktree.id);
  }
  async function authorizedWorkspace(ws, { registeredOnly = false } = {}) {
    if (typeof ws !== 'string' || !path.isAbsolute(ws) || ws.split(/[/\\]/).includes('..')) throw new Error('Unknown workspace.');
    const managed = await trees.root();
    if (ws.startsWith(managed + path.sep)) {
      if (removing.has(ws)) throw new Error('Worktree is unavailable.');
      await trees.ownedCheckout(ws);
      return ws;
    }
    if (!store.state.workspaces.includes(ws) && (registeredOnly || !store.state.sessions.some(s => (s.projectWorkspace || s.workspace) === ws))) {
      throw new Error('Unknown workspace.');
    }
    const real = await fs.promises.realpath(ws);
    if (real === managed || real.startsWith(managed + path.sep) ||
        (store.state.workspaceRoots[ws] && real !== store.state.workspaceRoots[ws]) || !(await fs.promises.stat(real)).isDirectory()) {
      throw new Error('Workspace registration no longer matches the directory.');
    }
    store.state.workspaceRoots[ws] ??= real; // Pin a pre-v0.4 registration on first use.
    return real;
  }

  function pendingPlan(session, messageId) {
    const index = session.messages.findIndex(m => m.id === messageId);
    const plan = session.messages[index];
    const request = session.messages[index - 1];
    if (request?.role !== 'user' || plan.role !== 'assistant' || plan.status !== 'done' ||
        plan.approval?.planMessageId !== messageId || !plan.content.trim()) {
      throw new Error('Choose a completed plan in this session.');
    }
    if (plan.approval.status !== 'pending') throw conflict('This plan has already been resolved.');
    return { plan, request };
  }

  function planContext({ plan, request }, instruction) {
    return ['[Original request]', request.expandedPrompt ?? request.content, '[Plan]', plan.content, '[Current user request]', instruction].join('\n\n');
  }

  // sessionAction holds the lock. Keep the gate pending if its snapshot cannot be written.
  function commitDecision(session, plan, fields, commit) {
    const previous = plan.approval, mode = session.mode, updatedAt = session.updatedAt;
    plan.approval = { ...previous, ...fields, resolvedAt: Date.now() };
    try { return commit(plan.approval); }
    catch (err) {
      plan.approval = previous;
      Object.assign(session, { mode, updatedAt });
      throw err;
    }
  }

  async function location(source, isolated, harness) {
    if (!isolated) return { workspace: source.workspace };
    const worktree = await trees.create(source.workspace, harness + '-' + crypto.randomUUID().slice(0, 12));
    return { workspace: worktree.path, projectWorkspace: source.projectWorkspace || source.workspace, worktree };
  }
  async function validateGoalSession(session) {
    if (!session) throw conflict('The session is no longer available.');
    await checkCheckout(session);
    return authorizedWorkspace(session.workspace);
  }
  const goals = createPersistentEngine({
    store, broadcast, terminal, demo, skydive, execute: executeOnSession, activeRuns, preparing,
    validate: validateGoalSession,
    async prepare(goal, signal) {
      if (goal.sessionId) {
        const session = store.getSession(goal.sessionId);
        await validateGoalSession(session);
        return session;
      }
      const workspace = await authorizedWorkspace(goal.workspace);
      signal.throwIfAborted();
      const loc = await location({ workspace }, goal.isolatedWorktree, goal.harness);
      if (signal.aborted && loc.worktree) await trees.cleanup(loc.workspace);
      signal.throwIfAborted();
      const session = store.createSession({ ...loc, title: goal.title, harness: goal.harness, simulated: demo });
      broadcast('session_created', { session });
      return session;
    },
  });
  async function topHarnesses(simulated) {
    return arenaTargets(simulated ? {} : await discoverHarnesses(), simulated);
  }

  async function delegate(session, task, targets, { raw, expandedPrompt, notice, arena, isolated, simulated, attachments }) {
    const locations = [];
    try {
      for (const target of targets) {
        const loc = await location(session, isolated, target);
        locations.push(loc);
        if (loc.worktree) reservedTrees.add(loc.workspace);
      }
    } catch (err) {
      // A failed checkout must not leave a half-started delegation.
      for (const loc of locations) if (loc.worktree) await trees.cleanup(loc.workspace);
      throw err;
    } finally { for (const loc of locations) reservedTrees.delete(loc.workspace); }
    const history = notice ? session.messages.slice(0, session.messages.indexOf(notice) - 1) : session.messages;
    const harnessPrompt = continuationPrompt({ ...session, messages: history }, task);
    if (!notice) {
      store.appendMessage(session.id, { role: 'user', content: raw, expandedPrompt, attachments });
      notice = store.appendMessage(session.id, { content: 'Parallel delegation', delegationResults: [], arena, isolatedWorktree: isolated });
    } else {
      notice.arena = true;
      if (isolated) notice.isolatedWorktree = true;
      store.save();
    }
    const children = targets.map((target, i) => {
      const child = store.createSession({
        ...locations[i], title: `#${target} ${task.slice(0, 34)}`, harness: target, parentId: session.id,
        delegationMessageId: notice.id, effort: session.effort, mode: session.mode, sandbox: session.sandbox, simulated,
      });
      broadcast('session_created', { session: child });
      executeOnSession(child, task, { notifyParent: false, harnessPrompt, attachments });
      return child;
    });
    broadcast('session_updated', { session });
    return { delegated: true, arena, noticeId: notice.id, session, children };
  }

  async function sessionAction(req, res, id, action, status = 200) {
    try {
      const body = await readBody(req);
      const session = store.getSession(id);
      if (!session) return sendJson(res, 404, { error: 'Session not found' });
      if (preparing.has(id) || goals.owns(id)) throw conflict('A session action is in progress.');
      preparing.add(id);
      try { return sendJson(res, status, await action(session, body)); }
      finally { preparing.delete(id); }
    } catch (err) { return sendJson(res, err.status || 400, { error: err.message }); }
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
    // Browser-origin trust requires a loopback Host as well as a local socket.
    if (isLoopback(req.socket.remoteAddress) && ['localhost', '127.0.0.1', '[::1]'].includes(urlObj.hostname)) return true;
    const expected = store.state.token;
    const auth = req.headers.authorization || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const queryToken = urlObj.searchParams.get('token') || '';
    const candidate = bearer || queryToken;
    const supplied = Buffer.from(candidate);
    const stored = Buffer.from(expected);
    return supplied.length === stored.length && crypto.timingSafeEqual(supplied, stored);
  }

  let boundPort = port;

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = urlObj.pathname;

    // Health check (always accessible on local/LAN for status indicators)
    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, service: 'antigravity-host', version: VERSION, demo });
    }

    // Protect all API routes for non-loopback clients
    if (pathname.startsWith('/api/') && !authOk(req, urlObj)) {
      return sendJson(res, 401, { error: 'Unauthorized: missing or invalid AntigravityHost pairing token.' });
    }

    const goalRoute = pathname.match(/^\/api\/goals(?:\/([^/]+)(?:\/(start|pause|resume|approve))?)?$/);
    if (goalRoute || pathname.startsWith('/api/skydive/')) {
      if ((req.headers.origin && req.headers.origin !== urlObj.origin) || req.headers['sec-fetch-site'] === 'cross-site') {
        return sendJson(res, 403, { error: 'Use the paired host for this request.' });
      }
      try {
        const [, id, action] = goalRoute || [];
        if (req.method === 'GET') {
          if (goalRoute && !id) return sendJson(res, 200, { goals: store.listGoals() });
          if (id && !action) return sendJson(res, 200, { goal: goals.get(id) });
          if (pathname === '/api/skydive/doctor') return sendJson(res, 200, await skydive.doctor());
          const frameId = pathname.match(/^\/api\/skydive\/frames\/([\da-f-]{36})$/)?.[1];
          const frame = frameId && skydive.frame(frameId);
          if (frame) {
            res.writeHead(200, { 'Content-Type': frame.mime, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
              'Content-Security-Policy': "default-src 'none'; sandbox" });
            return res.end(frame.data);
          }
        }
        if (req.method === 'DELETE' && id && !action) {
          goals.remove(id);
          return sendJson(res, 200, { ok: true });
        }
        if (req.method === 'POST' && pathname === '/api/skydive/stop') {
          return sendJson(res, 200, { ok: true, stopped: goals.stopAll() });
        }
        if (['POST', 'PATCH'].includes(req.method)) {
          if (req.headers['content-type'] && req.headers['content-type'].split(';')[0] !== 'application/json') return sendJson(res, 415, { error: 'Expected application/json.' });
          const body = await readBody(req);
          if (!body || Array.isArray(body) || typeof body !== 'object') throw new Error('Expected goal fields.');
          if (req.method === 'PATCH' && id && !action) {
            if (body.workspace !== undefined) await authorizedWorkspace(body.workspace);
            return sendJson(res, 200, { goal: goals.patch(id, body) });
          }
          if (req.method === 'POST') {
            if (goalRoute && !id) {
              await authorizedWorkspace(body.workspace || store.state.activeWorkspace);
              return sendJson(res, 201, { goal: goals.create(body) });
            }
            if (action) {
              goals.get(id);
              return sendJson(res, 200, { goal: action === 'pause' ? goals.pause(id) : goals.launch(id, action, body) });
            }
            if (pathname === '/api/skydive/action') {
              const input = body.action ?? body.command ?? body;
              const command = normalizeAction(typeof input === 'string' && /^[a-z_]+$/.test(input) ? { ...body, type: input } : input);
              const goal = goals.create({ skydive: true, safetyMode: body.safetyMode ?? body.mode, sessionId: body.sessionId,
                prompt: body.intent || body.prompt || describeAction(command) }, command);
              try { goals.launch(goal.id, 'start'); }
              catch (error) { goals.remove(goal.id); throw error; }
              await goals.wait(goal.id);
              const result = goals.get(goal.id);
              return sendJson(res, 200, { ...result.lastAction, ok: result.phase === 'done', goalId: goal.id,
                phase: result.phase, pendingQuestion: result.pendingQuestion, goal: result });
            }
          }
        }
        return sendJson(res, 404, { error: 'Not found' });
      } catch (err) { return sendJson(res, err.status || 400, { error: err.message }); }
    }

    const execStop = pathname.match(/^\/api\/exec\/([^/]+)\/stop$/);
    if (req.method === 'POST' && (pathname === '/api/exec' || execStop)) {
      if ((req.headers.origin && req.headers.origin !== urlObj.origin) || req.headers['sec-fetch-site'] === 'cross-site') {
        return sendJson(res, 403, { error: 'Terminal requests must come from this host.' });
      }
      if (execStop) {
        const ok = terminal.stop(execStop[1]);
        return sendJson(res, ok ? 200 : 404, ok ? { ok } : { error: 'Command is no longer running.' });
      }
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
        return sendJson(res, 415, { error: 'Expected application/json.' });
      }
      try {
        const { workspace, command } = await readBody(req);
        const cwd = await authorizedWorkspace(workspace, { registeredOnly: true });
        if (removing.has(cwd)) throw new Error('Worktree is unavailable.');
        if (res.destroyed) return;
        // Fetch clients can subscribe atomically with their POST. JSON clients
        // can instead subscribe to the shared event stream before starting.
        if (req.headers.accept?.includes('text/event-stream')) {
          const id = terminal.start(cwd, command, (event, data) => {
            if (res.destroyed) return;
            if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform' });
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
            if (event === 'exec_done') res.end();
          });
          res.once('close', () => terminal.stop(id));
          return;
        }
        const id = terminal.start(cwd, command, broadcast);
        return sendJson(res, 202, { id });
      } catch (err) { return sendJson(res, err.status || 400, { error: err.message }); }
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
      // An authoritative snapshot closes the bootstrap/connect gap and repairs missed deltas on reconnect.
      res.write(`event: snapshot\ndata: ${JSON.stringify({ goals: store.listGoals(), sessions: store.listSessions(), workspaces: store.state.workspaces, activeWorkspace: store.state.activeWorkspace, recipes: store.listRecipes() })}\n\n`);
      discoverAgyEcosystem({ maxWaitMs: 0 }).then(agy => {
        if (sseClients.has(res)) res.write(`event: ecosystem_updated\ndata: ${JSON.stringify({ agy })}\n\n`);
      }).catch(() => {});
      req.on('close', () => sseClients.delete(res));
      return;
    }

    // Bootstrap payload
    if (req.method === 'GET' && pathname === '/api/bootstrap') {
      const [harnesses, agy, git] = await Promise.all([
        discoverHarnesses(),
        discoverAgyEcosystem({ maxWaitMs: 100 }),
        inspectGitWorkspace(store.state.activeWorkspace),
      ]);
      const lanIps = getLanAddresses();
      const lanUrl = lanIps.length
        ? `http://${lanIps[0]}:${boundPort}/?token=${encodeURIComponent(store.state.token)}`
        : `http://127.0.0.1:${boundPort}/`;
      const qrSvg = generateQrSvg(lanUrl);
      return sendJson(res, 200, {
        version: VERSION,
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
        goals: store.listGoals(),
        recipes: store.listRecipes(),
      });
    }

    if (demo && req.method === 'POST' && pathname === '/api/demo/workspace') {
      try {
        const { workspace, example } = await readBody(req);
        const cwd = await authorizedWorkspace(workspace);
        if (!['review', 'worktrees'].includes(example)) throw new Error('Unknown showcase.');
        const ready = example === 'review' ? await readWorkspaceFile(cwd, 'README.md').then(() => true, () => false) : await hasCommit(cwd);
        const project = ready ? workspace : await demoCheckout(store.dataDir);
        return sendJson(res, 200, { workspace: project });
      } catch (err) { return sendJson(res, 400, { error: err.message }); }
    }

    if (req.method === 'GET' && ['/api/files', '/api/file'].includes(pathname)) {
      const disconnected = new AbortController();
      res.once('close', () => disconnected.abort());
      try {
        const query = urlObj.searchParams;
        const root = await authorizedWorkspace(query.get('workspace') ?? store.state.activeWorkspace);
        return sendJson(res, 200, pathname === '/api/files'
          ? await listWorkspaceFiles(root, query.get('q') || '', disconnected.signal)
          : await readWorkspaceFile(root, query.get('path'), disconnected.signal));
      } catch (err) { return sendJson(res, 400, { error: err.message }); }
    }

    if (pathname === '/api/recipes' && req.method === 'GET') return sendJson(res, 200, { recipes: store.listRecipes() });
    if (pathname === '/api/recipes' && req.method === 'POST') {
      try {
        const body = await readBody(req);
        const recipe = store.saveRecipe(body);
        broadcast('recipes_updated', { recipes: store.listRecipes() });
        return sendJson(res, body.id ? 200 : 201, { recipe });
      } catch (err) { return sendJson(res, 400, { error: err.message }); }
    }
    const recipeMatch = pathname.match(/^\/api\/recipes\/([^/]+)$/);
    if (recipeMatch && req.method === 'DELETE') {
      try {
        if (!store.deleteRecipe(recipeMatch[1])) return sendJson(res, 404, { error: 'Recipe not found.' });
        broadcast('recipes_updated', { recipes: store.listRecipes() });
        return sendJson(res, 200, { ok: true });
      } catch (err) { return sendJson(res, 400, { error: err.message }); }
    }

    if (req.method === 'GET' && ['/api/git', '/api/git/diff'].includes(pathname)) {
      try {
        const ws = urlObj.searchParams.get('workspace') ?? store.state.activeWorkspace;
        const member = urlObj.searchParams.get('worktree');
        const known = store.state.workspaces.includes(ws) || store.state.sessions.some(s => s.workspace === ws);
        if ((member || pathname.endsWith('/diff')) && (!known || ws.split(/[/\\]/).includes('..'))) throw new Error('Unknown workspace.');
        const cwd = member ? await resolveGitMember(ws, member) : ws;
        return sendJson(res, 200, pathname === '/api/git' ? await inspectGitWorkspace(cwd) : await readGitDiff(cwd, urlObj.searchParams.get('file')));
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    if (pathname === '/api/worktrees' && ['POST', 'GET'].includes(req.method)) {
      try {
        if (req.method === 'GET') return sendJson(res, 200, { worktrees: await trees.list(urlObj.searchParams.get('workspace') || store.state.activeWorkspace) });
        const { workspace, slug } = await readBody(req);
        return sendJson(res, 201, { worktree: await trees.create(workspace, slug) });
      } catch (err) { return sendJson(res, 400, { error: err.message }); }
    }

    if (req.method === 'POST' && pathname === '/api/worktrees/cleanup') {
      try {
        const { path: target } = await readBody(req);
        if (typeof target !== 'string' || !path.isAbsolute(target)) throw new Error('An absolute worktree path is required.');
        const bound = store.state.sessions.filter(s => usesCheckout(s, target));
        if (removing.has(target) || reservedTrees.has(target) || terminal.uses(target) || bound.some(s => activeRuns.has(s.id) || preparing.has(s.id) || goals.owns(s.id))) throw conflict('This worktree is in use.');
        removing.add(target);
        try {
          await trees.cleanup(target);
          for (const s of bound) {
            if (s.worktree) s.worktree.released = true;
            broadcast('session_updated', { session: s });
          }
          store.state.workspaces = store.state.workspaces.filter(ws => ws !== target);
          if (store.state.activeWorkspace === target) store.state.activeWorkspace = store.state.workspaces[0] || workspace;
          store.save();
          broadcast('workspaces_updated', { workspaces: store.state.workspaces, activeWorkspace: store.state.activeWorkspace });
          return sendJson(res, 200, { ok: true });
        } finally { removing.delete(target); }
      } catch (err) { return sendJson(res, err.status || 400, { error: err.message }); }
    }

    if (req.method === 'GET' && pathname === '/api/search') {
      return sendJson(res, 200, store.search((urlObj.searchParams.get('q') || '').slice(0, 256)));
    }

    // Workspace switch/add
    if (req.method === 'POST' && pathname === '/api/workspaces') {
      try {
        const body = await readBody(req);
        const dir = String(body.path || '').trim();
        if (!dir || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return sendJson(res, 400, { error: 'Workspace directory does not exist.' });
        const clean = store.ensureWorkspace(dir, { rebind: true });
        broadcast('workspaces_updated', { workspaces: store.state.workspaces, activeWorkspace: clean });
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
        if (body.harness && !Object.hasOwn(HARNESS_META, body.harness)) throw new Error('Unknown harness.');
        const harness = body.harness || 'agy';
        const source = { workspace: body.workspace || store.state.activeWorkspace };
        await checkCheckout(source);
        const loc = await location(source, checkIsolation(body.isolatedWorktree), harness);
        const s = store.createSession({ ...body, worktree: null, simulated: false, forkedFromMessageId: null, ...loc });
        broadcast('session_created', { session: s });
        return sendJson(res, 201, { session: s });
      } catch (e) {
        return sendJson(res, 400, { error: e.message });
      }
    }

    const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
    if (req.method === 'PATCH' && sessionMatch) {
      const session = store.getSession(sessionMatch[1]);
      if (!session) return sendJson(res, 404, { error: 'Session not found' });
      try {
        const body = await readBody(req);
        if (!body || Array.isArray(body) || typeof body !== 'object' || !Object.keys(body).length) throw new Error('Expected session fields.');
        const patch = {};
        for (const [key, value] of Object.entries(body)) {
          if (['pinned', 'unread', 'sandbox'].includes(key) && typeof value === 'boolean') patch[key] = value;
          else if (key === 'title' && typeof value === 'string' && value.trim()) patch.title = value.trim().slice(0, 80);
          else if (key === 'effort' && (['low', 'medium', 'high', 'xhigh', 'max'].includes(value) || (session.harness === 'codex' && value === 'persistent'))) patch.effort = value;
          else if (key === 'mode' && ['auto', 'accept-edits', 'plan'].includes(value)) patch.mode = value;
          else throw new Error(`Invalid session field: ${key}`);
        }
        store.updateSession(session.id, patch);
        broadcast('session_updated', { session, changedFields: Object.keys(patch) });
        return sendJson(res, 200, { session });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    const promptMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/prompt$/);
    if (req.method === 'POST' && promptMatch) {
      return sessionAction(req, res, promptMatch[1], async (session, body) => {
        const input = String(body.prompt || '').trim();
        if (!input) throw new Error('Prompt is empty');
        const revision = body.revisePlanMessageId === undefined ? null : pendingPlan(session, body.revisePlanMessageId);
        if (revision && activeRuns.has(session.id)) throw conflict('Wait for the current run to finish before revising.');
        const { text, mode } = revision ? { text: input, mode: 'plan' } : store.expandRecipe(input);
        const isolated = checkIsolation(body.isolatedWorktree) || Boolean(session.worktree);
        const parsed = parseDelegation(text);
        if (revision && parsed.isDelegation) throw new Error('Revise the plan in its original conversation.');
        if (!parsed.cleanPrompt) throw new Error('Add a task after #arena.');
        await checkCheckout(session);
        const fileRoot = body.attachmentWorkspace ?? session.workspace;
        if (fileRoot !== session.workspace && !(session.worktree && !session.messages.length && fileRoot === session.projectWorkspace)) {
          throw new Error('Attachments must come from this conversation’s workspace.');
        }
        const attachments = await captureAttachments(() => authorizedWorkspace(fileRoot), text, body.attachments, revision?.request.attachments, body.snippets);
        const expandedPrompt = text !== input ? text : undefined;

        const patch = {};
        if (body.harness && !session.messages.length && Object.hasOwn(HARNESS_META, body.harness)) patch.harness = body.harness;
        for (const key of ['model', 'effort', 'mode']) if (typeof body[key] === 'string') patch[key] = body[key];
        if (mode) patch.mode = mode;
        if (typeof body.sandbox === 'boolean') patch.sandbox = body.sandbox;
        const harness = patch.harness || session.harness;
        if (parsed.isDelegation) {
          const simulated = demo || session.simulated || harness === 'demo';
          const top = parsed.arena ? await topHarnesses(simulated) : [];
          const targets = [...new Set([...parsed.targets, ...top])];
          if (!targets.length) throw new Error('No harness CLIs are installed. Run the host with --demo to try the arena.');
          if (Object.keys(patch).length) store.updateSession(session.id, patch);
          return delegate(session, parsed.cleanPrompt, targets, { raw: input, expandedPrompt, arena: Boolean(parsed.arena), isolated, simulated, attachments });
        }

        if (isolated && !session.worktree) {
          if (activeRuns.has(session.id)) throw conflict('Stop the current run before moving it to a worktree.');
          Object.assign(patch, await location(session, true, harness), { externalConversationId: '' });
        }
        if (Object.keys(patch).length) store.updateSession(session.id, patch);
        const start = () => executeOnSession(session, input, {
          attachments, expandedPrompt, harnessPrompt: revision ? planContext(revision, text) : undefined,
        });
        const turn = revision ? commitDecision(session, revision.plan, { status: 'rejected', reason: 'revision' }, start) : start();
        return { delegated: false, session, ...turn };
      });
    }

    const approvalMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/approve$/);
    if (req.method === 'POST' && approvalMatch) {
      return sessionAction(req, res, approvalMatch[1], async (session, { messageId, decision, mode = 'auto', note = '' }) => {
        if (!['approve', 'reject'].includes(decision) || !['auto', 'accept-edits'].includes(mode) ||
            typeof note !== 'string' || note.length > 2000 || note.includes('\0')) throw new Error('Invalid approval decision, mode or note.');
        const selected = pendingPlan(session, messageId);
        const details = note.trim() ? { note: note.trim() } : {};
        if (decision === 'reject') {
          return commitDecision(session, selected.plan, { ...details, status: 'rejected' }, approval => {
            store.updateSession(session.id, { updatedAt: approval.resolvedAt });
            broadcast('session_updated', { session });
            return { session, approval };
          });
        }
        if (activeRuns.has(session.id)) throw conflict('Wait for the current run to finish before approving.');
        await checkCheckout(session);
        return commitDecision(session, selected.plan, { ...details, status: 'approved', targetMode: mode }, approval => {
          session.mode = mode;
          const instruction = ['Execute the approved plan.', approval.note].filter(Boolean).join('\n\n');
          const turn = executeOnSession(session, instruction, {
            harnessPrompt: planContext(selected, instruction), attachments: selected.request.attachments,
          });
          return { session, approval, ...turn };
        });
      });
    }

    const arenaMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/arena\/([^/]+)\/(compare|adopt)$/);
    if (req.method === 'POST' && arenaMatch) {
      const [, id, noticeId, action] = arenaMatch;
      return sessionAction(req, res, id, async (parent, body) => {
        const index = parent.messages.findIndex(m => m.id === noticeId && m.delegationResults);
        if (index < 1) throw new Error('Delegation turn not found in this session.');
        const notice = parent.messages[index];
        if (action === 'compare') {
          if (notice.arena || notice.winner) return { arena: true, noticeId, session: parent, children: [] };
          const original = parent.messages[index - 1];
          const task = parseDelegation(original.expandedPrompt ?? original.content).cleanPrompt;
          const simulated = demo || parent.simulated || parent.harness === 'demo';
          const targets = (await topHarnesses(simulated)).filter(id => !notice.delegationResults.some(r => r.harness === id));
          if (targets.length) await checkCheckout(parent);
          const isolated = checkIsolation(body.isolatedWorktree) || Boolean(parent.worktree || notice.isolatedWorktree);
          return delegate(parent, task, targets, { notice, arena: true, simulated, isolated, attachments: original.attachments });
        }

        const card = notice.delegationResults.find(r => r.childId === body.childId && r.messageId === body.messageId);
        if (!card) throw new Error('Result does not belong to this delegation turn.');
        if (notice.winner) {
          if (notice.winner.childId === card.childId && notice.winner.messageId === card.messageId) return { session: parent };
          throw conflict('A winner has already been adopted for this turn.');
        }
        const answer = resultMessage(store, card);
        if (card.status !== 'done' || answer?.status !== 'done' || !answer.content.trim()) throw conflict('Only a completed answer can be adopted.');
        if (activeRuns.has(id)) throw conflict('Wait for the parent run to finish before adopting.');
        const adoptedFrom = { noticeId, childId: card.childId, messageId: card.messageId };
        notice.winner = { childId: card.childId, messageId: card.messageId };
        card.response = structuredClone(answer);
        parent.externalConversationId = '';
        store.appendMessage(id, { ...structuredClone(answer), harness: card.harness, adoptedFrom });
        broadcast('session_updated', { session: parent });
        return { session: parent };
      });
    }

    const forkMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/fork$/);
    if (req.method === 'POST' && forkMatch) {
      return sessionAction(req, res, forkMatch[1], async (source, body) => {
        const harness = body.harness ?? body.targetHarness ?? source.harness;
        if (!Object.hasOwn(HARNESS_META, harness)) throw new Error('Unknown harness.');
        const messages = forkMessages(store, source, body.upToMessageId);
        await checkCheckout(source);
        const loc = await location(source, checkIsolation(body.isolatedWorktree) || Boolean(source.worktree), harness);
        const child = store.createSession({
          ...loc, title: 'Fork · ' + source.title, harness, parentId: source.id, forkedFromMessageId: messages.at(-1)?.id,
          model: harness === source.harness ? source.model : '', effort: source.effort, mode: source.mode,
          sandbox: source.sandbox, simulated: source.simulated,
        }, messages);
        broadcast('session_created', { session: child });
        return { session: child };
      }, 201);
    }

    const exportMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/export$/);
    if (req.method === 'GET' && exportMatch) {
      const session = store.getSession(exportMatch[1]);
      if (!session) return sendJson(res, 404, { error: 'Session not found' });
      const format = urlObj.searchParams.get('format') ?? 'md';
      if (!['md', 'json'].includes(format)) return sendJson(res, 400, { error: 'Choose md or json.' });
      const name = session.title.replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'conversation';
      res.writeHead(200, {
        'Content-Type': (format === 'md' ? 'text/markdown' : 'application/json') + '; charset=utf-8',
        'Content-Disposition': `attachment; filename="${name}.${format}"`,
        'Cache-Control': 'no-store',
      });
      return res.end(exportTranscript(store, session, format));
    }

    const handoffMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/handoff$/);
    if (req.method === 'POST' && handoffMatch) {
      return sessionAction(req, res, handoffMatch[1], async (source, body) => {
        const targetHarness = String(body.targetHarness || 'claude');
        if (!Object.hasOwn(HARNESS_META, targetHarness)) throw new Error('Unknown target harness');
        await checkCheckout(source);
        const loc = await location(source, checkIsolation(body.isolatedWorktree) || Boolean(source.worktree), targetHarness);
        const handoffPrompt = buildHandoffPrompt({ ...source, workspace: loc.workspace }, targetHarness, String(body.note || ''));
        const child = store.createSession({
          ...loc, title: `Handoff → ${HARNESS_META[targetHarness].short}: ${source.title.slice(0, 26)}`,
          harness: targetHarness, parentId: source.parentId || source.id, handoffFrom: source.id,
          effort: source.effort, mode: source.mode, sandbox: source.sandbox, simulated: source.simulated,
        });
        broadcast('session_created', { session: child });
        executeOnSession(child, handoffPrompt);
        return { session: child };
      }, 201);
    }

    // Stop active session run
    const stopMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/stop$/);
    if (req.method === 'POST' && stopMatch) {
      const sid = stopMatch[1];
      if (!store.getSession(sid)) return sendJson(res, 404, { error: 'Session not found' });
      goals.pauseSession(sid);
      activeRuns.get(sid)?.abort();
      return sendJson(res, 200, { ok: true });
    }

    // Delete session
    if (req.method === 'DELETE' && sessionMatch) {
      const sid = sessionMatch[1];
      const ids = store.descendantIds(sid);
      if (ids.some(id => preparing.has(id) || goals.owns(id))) return sendJson(res, 409, { error: 'A session action is in progress.' });
      for (const id of ids) activeRuns.get(id)?.abort();
      const ok = store.deleteSession(sid);
      if (ok) broadcast('session_deleted', { id: sid, ids });
      return sendJson(res, ok ? 200 : 404, { ok });
    }

    // Native D-one Agent MCP Bridge endpoints
    if (req.method === 'GET' && pathname === '/api/done/tasks') {
      const resMcp = await callDoneMcpTool('done_list_tasks', { include_done: true }, store.state.doneBridge);
      return sendJson(res, 200, resMcp);
    }

    if (req.method === 'POST' && pathname === '/api/done/run') {
      let claimedId, reserved;
      try {
        const body = await readBody(req);
        const taskId = String(body.taskId || '');
        const taskText = String(body.text || '').trim();
        const harness = Object.hasOwn(HARNESS_META, body.harness) ? body.harness : 'agy';
        if (!taskId || !taskText) return sendJson(res, 400, { error: 'taskId and text required' });
        if (claimingTasks.has(taskId) || store.state.sessions.some(s => s.doneTaskId === taskId && (s.status === 'running' || s.doneSync === 'syncing'))) {
          return sendJson(res, 409, { error: 'This task is already running.' });
        }
        claimingTasks.add(taskId);
        claimedId = taskId;

        const source = store.state.sessions.find(s => s.worktree && s.workspace === body.workspace) ||
          { workspace: store.state.workspaces.includes(body.workspace) ? body.workspace : store.state.activeWorkspace };
        await checkCheckout(source);
        const loc = await location(source, Boolean(source.worktree), harness);
        if (loc.worktree) { reserved = loc.workspace; reservedTrees.add(reserved); }
        const claim = await callDoneMcpTool(
          'done_claim_task',
          { task_id: taskId, agent_name: `AntigravityHost (${HARNESS_META[harness].short})`, progress: 'AntigravityHost 正在处理…' },
          store.state.doneBridge,
        );
        if (!claim.ok) {
          if (loc.worktree) await trees.cleanup(loc.workspace);
          return sendJson(res, 502, { error: claim.error });
        }

        const s = store.createSession({
          title: `D-one: ${taskText.slice(0, 34)}`,
          harness,
          ...loc,
          doneTaskId: taskId,
        });
        broadcast('session_created', { session: s });
        executeOnSession(s, taskText);
        return sendJson(res, 201, { session: s });
      } catch (e) {
        return sendJson(res, 400, { error: e.message });
      } finally {
        if (claimedId) claimingTasks.delete(claimedId);
        if (reserved) reservedTrees.delete(reserved);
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
      goals.close();
      skydive.close();
      for (const run of activeRuns.values()) run.abort();
      activeRuns.clear();
      for (const client of sseClients) { try { client.end(); } catch {} }
      sseClients.clear();
      return Promise.all([terminal.close(), new Promise(resolve => server.close(resolve))]);
    },
  };
}
