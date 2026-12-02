import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export function defaultDataDir() {
  return process.env.AGY_HOST_DATA_DIR || path.join(os.homedir(), '.antigravity-host');
}

export class HostStore {
  constructor(dataDir = defaultDataDir()) {
    this.dataDir = dataDir;
    this.statePath = path.join(dataDir, 'state.json');
    this.backupPath = path.join(dataDir, 'state.backup.json');
    this.state = this._load();
  }

  _defaultState() {
    return {
      version: 1,
      token: crypto.randomBytes(24).toString('base64url'),
      workspaces: [],
      activeWorkspace: '',
      doneBridge: {
        endpoint: 'http://127.0.0.1:48920/mcp',
        token: '',
        autoLoadLocalConfig: true,
      },
      sessions: [],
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

  ensureWorkspace(dir) {
    const clean = path.resolve(dir || process.cwd());
    if (!this.state.workspaces.includes(clean)) {
      this.state.workspaces.unshift(clean);
      this.state.workspaces = this.state.workspaces.slice(0, 12);
    }
    this.state.activeWorkspace = clean;
    this.save();
    return clean;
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
    const entry = {
      id: crypto.randomUUID(),
      role: msg.role || 'assistant',
      harness: msg.harness || s.harness,
      content: String(msg.content || ''),
      thoughts: String(msg.thoughts || ''),
      tools: Array.isArray(msg.tools) ? msg.tools : [],
      status: msg.status || 'done',
      durationMs: msg.durationMs ?? null,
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
    this.save();
    return entry;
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
