import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const builtins = [
  ['review', 'Review the current changes. Identify correctness issues and missing tests, with file references.'],
  ['test', 'Run the relevant tests and report failures, their causes, and the commands used.'],
  ['fix', 'Diagnose the reported issue, implement a focused fix, and verify it with the relevant tests.'],
  ['plan', 'Draft an implementation plan with concrete steps and verification. Wait for approval before making changes.'],
  ['diff', 'Summarize the working tree and staged changes. Highlight behavior changes and affected files.'],
  ['arena', 'Compare approaches to the current workspace changes and recommend a next step.'],
].map(([name, prompt]) => ({ id: name, name, prompt, builtin: true }));

export function defaultDataDir() {
  return process.env.AGY_HOST_DATA_DIR || path.join(os.homedir(), '.antigravity-host');
}

export class HostStore {
  constructor(dataDir = defaultDataDir()) {
    this.dataDir = dataDir;
    this.statePath = path.join(dataDir, 'state.json');
    this.backupPath = path.join(dataDir, 'state.backup.json');
    this.state = this._load();
    for (const goal of this.state.goals) {
      if (!['planning', 'executing', 'verifying', 'retrying'].includes(goal.phase)) continue;
      const pendingQuestion = 'Host restarted. Inspect the last checkpoint and workspace before resuming.';
      this.checkpointGoal(goal.id, { phase: 'needs_human', pendingQuestion, gate: 'interrupted' }, pendingQuestion);
    }
  }

  _defaultState() {
    return {
      version: 1,
      token: crypto.randomBytes(24).toString('base64url'),
      workspaces: [],
      activeWorkspace: '',
      workspaceRoots: {},
      recipes: [],
      doneBridge: {
        endpoint: 'http://127.0.0.1:48920/mcp',
        token: '',
        autoLoadLocalConfig: true,
      },
      sessions: [],
      goals: [],
    };
  }

  _load() {
    for (const fp of [this.statePath, this.backupPath]) {
      if (fs.existsSync(fp)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
          if (parsed && typeof parsed === 'object') {
            return {
              ...this._defaultState(),
              ...parsed,
              sessions: (Array.isArray(parsed.sessions) ? parsed.sessions : []).map(s => ({
                pinned: false, unread: false, durationMs: null,
                ...s,
                messages: (s.messages || []).map(m => ({ durationMs: null, ...m })),
              })),
              workspaces: Array.isArray(parsed.workspaces) ? parsed.workspaces : [],
              recipes: Array.isArray(parsed.recipes) ? parsed.recipes : [],
              goals: Array.isArray(parsed.goals) ? parsed.goals : [],
            };
          }
        } catch {
          // Try backup or fallback to default state
        }
      }
    }
    return this._defaultState();
  }

  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    if (fs.existsSync(this.statePath)) {
      try {
        const cur = fs.readFileSync(this.statePath);
        if (cur.length > 2) fs.writeFileSync(this.backupPath, cur);
      } catch {}
    }
    const tmp = `${this.statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, this.statePath);
  }

  ensureWorkspace(dir, { rebind = false } = {}) {
    const clean = path.resolve(dir || process.cwd());
    // Keep the display path, but bind file access to the directory registered here.
    if (rebind || !this.state.workspaceRoots[clean]) {
      try { this.state.workspaceRoots[clean] = fs.realpathSync(clean); } catch { /* A historical workspace can be offline. */ }
    }
    if (!this.state.workspaces.includes(clean)) {
      this.state.workspaces.unshift(clean);
      this.state.workspaces = this.state.workspaces.slice(0, 12);
    }
    this.state.activeWorkspace = clean;
    this.save();
    return clean;
  }

  listGoals() { return this.state.goals; }

  getGoal(id) { return this.state.goals.find(goal => goal.id === id); }

  writeGoals(goals) {
    const previous = this.state.goals;
    this.state.goals = goals;
    try { this.save(); }
    catch (error) { this.state.goals = previous; throw error; }
  }

  checkpointGoal(id, changes, summary) {
    const previous = this.getGoal(id);
    const updatedAt = new Date().toISOString();
    const goal = { ...previous, ...changes, id, updatedAt };
    const checkpoint = { phase: goal.phase, iteration: goal.iteration, at: updatedAt, summary, sessionId: goal.sessionId };
    goal.checkpoints = [...(previous?.checkpoints || []), checkpoint];
    this.writeGoals([goal, ...this.state.goals.filter(entry => entry.id !== id)]);
    return goal;
  }

  deleteGoal(id) { this.writeGoals(this.state.goals.filter(goal => goal.id !== id)); }

  listRecipes() { return [...builtins, ...this.state.recipes]; }

  _writeRecipes(recipes) {
    const previous = this.state.recipes;
    this.state.recipes = recipes;
    try { this.save(); }
    catch (err) { this.state.recipes = previous; throw err; }
  }

  saveRecipe({ id, name, prompt }) {
    if (typeof name !== 'string' || !/^\/?[a-z][a-z0-9-]{0,31}$/.test(name)) throw new Error('Use a command name of 1–32 lowercase letters, digits or hyphens, starting with a letter.');
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 4000 || prompt.includes('\0')) throw new Error('Enter a prompt of 1–4000 characters.');
    name = name.replace(/^\//, '');
    const existing = this.state.recipes.find(r => r.id === id);
    if (id !== undefined && !existing) throw new Error('Choose an existing custom recipe to edit.');
    if (this.listRecipes().some(r => r.name === name && r.id !== id)) throw new Error('This command name is already in use.');
    if (!existing && this.state.recipes.length >= 64) throw new Error('Custom recipe limit reached (64).');
    const recipe = { id: id ?? crypto.randomUUID(), name, prompt: prompt.trim(), builtin: false };
    this._writeRecipes(existing ? this.state.recipes.map(r => r === existing ? recipe : r) : [...this.state.recipes, recipe]);
    return recipe;
  }

  deleteRecipe(id) {
    if (builtins.some(r => r.id === id)) throw new Error('Built-in recipes are read-only.');
    const index = this.state.recipes.findIndex(r => r.id === id);
    if (index < 0) return false;
    this._writeRecipes(this.state.recipes.filter(r => r.id !== id));
    return true;
  }

  expandRecipe(text) {
    const command = text.match(/^\/([a-z][a-z0-9-]*)(?=\s|$)/);
    const recipe = command && this.listRecipes().find(r => r.name === command[1]);
    if (!recipe) return { text };
    const task = text.slice(command[0].length).trim();
    if (recipe.id === 'arena') return { text: '#arena ' + (task || recipe.prompt) };
    return { text: [recipe.prompt, task].filter(Boolean).join('\n\n'), ...(recipe.id === 'plan' && { mode: 'plan' }) };
  }

  listSessions() {
    return this.state.sessions.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  getSession(id) {
    return this.state.sessions.find(s => s.id === id) || null;
  }

  createSession({
    title = 'New Antigravity Session',
    harness = 'agy',
    workspace = this.state.activeWorkspace || process.cwd(),
    parentId = null,
    delegationMessageId = null,
    worktree = null,
    projectWorkspace = workspace,
    forkedFromMessageId = null,
    simulated = false,
    handoffFrom = null,
    model = '',
    effort = 'high',
    mode = 'auto',
    sandbox = true,
    doneTaskId = '',
  } = {}, messages = []) {
    const now = Date.now();
    const session = {
      id: crypto.randomUUID(),
      title: String(title).slice(0, 80),
      harness,
      workspace: path.resolve(workspace || process.cwd()),
      ...(worktree && { worktree, projectWorkspace: path.resolve(projectWorkspace) }),
      ...(forkedFromMessageId && { forkedFromMessageId }),
      ...(simulated && { simulated: true }),
      parentId: parentId || null,
      delegationMessageId,
      handoffFrom: handoffFrom || null,
      externalConversationId: '',
      model: model || '',
      effort: effort || 'high',
      mode: mode || 'auto',
      sandbox: sandbox !== false,
      doneTaskId: doneTaskId || '',
      pinned: false,
      unread: false,
      durationMs: null,
      status: 'idle', // idle | running | error
      createdAt: now,
      updatedAt: now,
      messages,
    };
    this.state.sessions.unshift(session);
    this.ensureWorkspace(session.projectWorkspace || session.workspace);
    return session;
  }

  appendMessage(sessionId, msg) {
    const s = this.getSession(sessionId);
    if (!s) return null;
    const entry = this._appendMessage(s, msg);
    this.save();
    return entry;
  }

  _appendMessage(s, msg) {
    const entry = {
      id: crypto.randomUUID(),
      role: msg.role || 'assistant',
      harness: msg.harness || s.harness,
      content: String(msg.content || ''),
      thoughts: String(msg.thoughts || ''),
      tools: Array.isArray(msg.tools) ? msg.tools : [],
      status: msg.status || 'done',
      durationMs: msg.durationMs ?? null,
      ...(msg.mode && { mode: msg.mode }),
      ...(msg.expandedPrompt && { expandedPrompt: msg.expandedPrompt }),
      ...(msg.attachments?.length && { attachments: msg.attachments }),
      ...(msg.thoughtDurationMs != null && { thoughtDurationMs: msg.thoughtDurationMs }),
      ...(msg.adoptedFrom && { adoptedFrom: msg.adoptedFrom }),
      ...(msg.arena && { arena: true }),
      ...(msg.isolatedWorktree && { isolatedWorktree: true }),
      ...(msg.delegationResults ? { delegationResults: msg.delegationResults } : {}),
      ts: Date.now(),
    };
    s.messages.push(entry);
    s.updatedAt = entry.ts;
    if (s.messages.length === 1 && entry.role === 'user' && s.title.startsWith('New ')) {
      const title = entry.content.replace(/\s+/g, ' ').trim();
      if (title) s.title = title.length > 64 ? title.slice(0, 63).trimEnd() + '…' : title;
    }
    return entry;
  }

  // Persist both messages, the gate decision (if any), and running state before starting the CLI.
  beginRun(session, userTurn) {
    const before = { ...session }, messageCount = session.messages.length;
    const origin = this.getSession(session.parentId);
    const notice = origin?.messages.find(m => m.id === session.delegationMessageId);
    const previousCards = notice?.delegationResults?.slice(), previousTime = origin?.updatedAt;
    try {
      const userMsg = this._appendMessage(session, { ...userTurn, role: 'user' });
      const assistantMsg = this._appendMessage(session, { role: 'assistant', mode: session.mode, status: 'running' });
      const parent = this.updateDelegationResult(session, assistantMsg);
      this.updateSession(session.id, { status: 'running', unread: false, durationMs: null });
      return { userMsg, assistantMsg, parent };
    } catch (err) {
      // Keep live object identities for other running sessions and SSE listeners.
      Object.assign(session, before);
      session.messages.length = messageCount;
      if (previousCards) { notice.delegationResults = previousCards; origin.updatedAt = previousTime; }
      throw err;
    }
  }

  updateSession(sessionId, patch) {
    const s = this.getSession(sessionId);
    if (!s) return null;
    // Reading or pinning a thread must not move it to the top of Recent.
    Object.assign(s, patch);
    if (Object.keys(patch).some(key => key !== 'unread' && key !== 'pinned')) s.updatedAt = Date.now();
    this.save();
    return s;
  }

  updateDelegationResult(child, message) {
    const parent = this.getSession(child.parentId);
    const notice = parent?.messages.find(m => m.id === child.delegationMessageId);
    if (!notice?.delegationResults) return null;
    const card = {
      childId: child.id,
      harness: child.harness,
      messageId: message.id,
      status: message.status,
      durationMs: message.durationMs,
      snippet: (message.content || '').replace(/\s+/g, ' ').trim().slice(0, 200),
    };
    const index = notice.delegationResults.findIndex(r => r.childId === child.id);
    const previous = notice.delegationResults[index];
    // Continuing a finished arena lane must not replace the answer to the original task.
    if (previous?.response || (notice.arena && previous?.status === 'done' && previous.messageId !== message.id)) return null;
    if (index === -1) notice.delegationResults.push(card);
    else notice.delegationResults[index] = card;
    parent.updatedAt = Date.now();
    if (message.status !== 'running') parent.unread = true;
    return parent;
  }

  recoverInterruptedRuns() {
    for (const s of this.state.sessions) {
      if (s.doneSync === 'syncing') s.doneSync = 'unknown';
      if (s.status !== 'running') continue;
      s.status = 'error';
      s.unread = true;
      for (const m of s.messages.filter(m => m.status === 'running')) {
        m.status = 'error';
        m.content += (m.content ? '\n\n' : '') + 'Host stopped before this run finished.';
        for (const t of m.tools || []) if (t.status === 'running') t.status = 'stopped';
        this.updateDelegationResult(s, m);
      }
    }
  }

  search(query) {
    const q = query.trim().toLowerCase();
    const results = { sessions: [], messages: [], workspaces: [] };
    if (!q) return results;
    const sessions = this.listSessions();
    const workspaces = new Set([...this.state.workspaces, ...sessions.map(s => s.workspace)]);
    results.workspaces = [...workspaces].filter(w => w.toLowerCase().includes(q)).slice(0, 30);
    for (const s of sessions) {
      if (results.sessions.length < 30 && s.title.toLowerCase().includes(q)) {
        results.sessions.push({ id: s.id, title: s.title, workspace: s.workspace, harness: s.harness });
      }
      for (let i = s.messages.length - 1; i >= 0 && results.messages.length < 30; i--) {
        const m = s.messages[i];
        const content = [m.content, ...(m.delegationResults || []).map(r => r.snippet)].join(' ').trim();
        const at = content.toLowerCase().indexOf(q);
        if (at >= 0) results.messages.push({
          sessionId: s.id, messageId: m.id, title: s.title,
          snippet: content.slice(Math.max(0, at - 40), at + q.length + 80).replace(/\s+/g, ' '),
        });
      }
    }
    return results;
  }

  descendantIds(sessionId) {
    if (!this.getSession(sessionId)) return [];
    const ids = new Set([sessionId]);
    for (const id of ids) {
      for (const s of this.state.sessions) if (s.parentId === id) ids.add(s.id);
    }
    return [...ids];
  }

  deleteSession(sessionId) {
    const ids = new Set(this.descendantIds(sessionId));
    if (!ids.size) return false;
    this.state.sessions = this.state.sessions.filter(s => !ids.has(s.id));
    this.save();
    return true;
  }
}
