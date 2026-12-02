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
              sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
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
    handoffFrom = null,
    model = '',
    effort = 'high',
    mode = 'auto',
    sandbox = true,
    doneTaskId = '',
  } = {}) {
    const now = Date.now();
    const session = {
      id: crypto.randomUUID(),
      title: String(title).slice(0, 80),
      harness,
      workspace: path.resolve(workspace || process.cwd()),
      parentId: parentId || null,
      handoffFrom: handoffFrom || null,
      externalConversationId: '',
      model: model || '',
      effort: effort || 'high',
      mode: mode || 'auto',
      sandbox: sandbox !== false,
      doneTaskId: doneTaskId || '',
      status: 'idle', // idle | running | error
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    this.state.sessions.unshift(session);
    this.ensureWorkspace(session.workspace);
    this.save();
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
      ts: Date.now(),
    };
    s.messages.push(entry);
    s.updatedAt = entry.ts;
    if (s.messages.length === 1 && entry.role === 'user' && s.title.startsWith('New ')) {
      s.title = entry.content.replace(/\s+/g, ' ').slice(0, 44) || s.title;
    }
    this.save();
    return entry;
  }

  updateSession(sessionId, patch) {
    const s = this.getSession(sessionId);
    if (!s) return null;
    Object.assign(s, patch, { updatedAt: Date.now() });
    this.save();
    return s;
  }

  deleteSession(sessionId) {
    const before = this.state.sessions.length;
    this.state.sessions = this.state.sessions.filter(s => s.id !== sessionId && s.parentId !== sessionId);
    if (this.state.sessions.length !== before) {
      this.save();
      return true;
    }
    return false;
  }
}
