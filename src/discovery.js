import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HARNESS_META } from './delegation.js';

export function buildSearchPath() {
  const home = os.homedir();
  const extra = [
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    path.join(home, '.local/bin'),
    path.join(home, '.npm-global/bin'),
    path.join(home, '.volta/bin'),
    path.join(home, '.pnpm'),
    path.join(home, 'Library/pnpm'),
    path.join(home, 'bin'),
    path.join(home, '.cargo/bin'),
  ];
  const nvmDir = path.join(home, '.nvm/versions/node');
  try {
    if (fs.existsSync(nvmDir)) {
      for (const v of fs.readdirSync(nvmDir).sort().reverse()) {
        extra.push(path.join(nvmDir, v, 'bin'));
      }
    }
  } catch {}
  const cur = (process.env.PATH || '').split(':');
  return Array.from(new Set([...cur, ...extra].filter(Boolean))).join(':');
}

export function whichSync(bin, searchPath = buildSearchPath()) {
  if (!bin) return null;
  for (const dir of searchPath.split(':')) {
    if (!dir) continue;
    const fp = path.join(dir, bin);
    try {
      fs.accessSync(fp, fs.constants.X_OK);
      if (fs.statSync(fp).isFile()) return fp;
    } catch {}
  }
  return null;
}

function runQuick(bin, args, timeoutMs = 4500, cwd = process.cwd()) {
  return new Promise(resolve => {
    execFile(
      bin,
      args,
      { cwd, timeout: timeoutMs, env: { ...process.env, PATH: buildSearchPath() }, maxBuffer: 512 * 1024 },
      (err, stdout, stderr) => {
        resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || '') });
      },
    );
  });
}

export function parseAgyPlugins(stdout) {
  const plugins = [];
  let cur = null;
  for (const rawLine of String(stdout || '').split('\n')) {
    const line = rawLine.trim();
    const m = line.match(/^-\s+([^\s(]+)\s*\(([^)]+)\)/);
    if (m) {
      const parts = m[2].split(',').map(s => s.trim());
      cur = { name: m[1], status: parts[0] || 'enabled', version: parts[1] || '', components: '' };
      plugins.push(cur);
    } else if (cur && line.startsWith('Components:')) {
      cur.components = line.replace(/^Components:\s*/, '');
    }
  }
  return plugins;
}

export async function discoverHarnesses() {
  const sp = buildSearchPath();
  const out = {};
  for (const [id, meta] of Object.entries(HARNESS_META)) {
    if (id === 'demo') {
      out[id] = { ...meta, installed: true, path: 'builtin' };
      continue;
    }
    const found = whichSync(meta.cli, sp);
    out[id] = { ...meta, installed: Boolean(found), path: found || '' };
  }
  return out;
}

let _agyCache = null;
let _agyCacheAt = 0;
let _agyInflight = null;

function readLocalMcpConfig() {
  const mcpServers = [];
  try {
    const cfgPath = path.join(os.homedir(), '.gemini/config/mcp_config.json');
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (cfg && typeof cfg.mcpServers === 'object') {
        mcpServers.push(...Object.keys(cfg.mcpServers));
      }
    }
  } catch {}
  return mcpServers;
}

function readLocalPluginsFallback() {
  const plugins = [];
  try {
    const dir = path.join(os.homedir(), '.gemini/config/plugins');
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        if (fs.statSync(full).isDirectory()) {
          plugins.push({ name, status: 'enabled', version: '', components: 'local' });
        }
      }
    }
  } catch {}
  return plugins;
}

export async function discoverAgyEcosystem({ maxWaitMs = 2500, force = false } = {}) {
  const agyPath = whichSync('agy');
  if (!agyPath) {
    return { installed: false, plugins: [], mcpServers: [], efforts: ['low', 'medium', 'high', 'xhigh', 'max'], modes: ['auto', 'accept-edits', 'plan'] };
  }

  const now = Date.now();
  if (!force && _agyCache && now - _agyCacheAt < 60_000) {
    return _agyCache;
  }

  if (!_agyInflight) {
    _agyInflight = (async () => {
      const [plugRes, mcpRes] = await Promise.all([
        runQuick(agyPath, ['plugin', 'list'], 3500),
        runQuick(agyPath, ['mcp', 'list'], 3500),
      ]);

      let plugins = parseAgyPlugins(plugRes.stdout);
      if (!plugins.length) plugins = readLocalPluginsFallback();

      const mcpServers = [];
      if (mcpRes.ok) {
        for (const line of mcpRes.stdout.split('\n')) {
          const t = line.trim();
          if (t.startsWith('- ')) mcpServers.push(t.slice(2).trim());
        }
      }
      if (!mcpServers.length) mcpServers.push(...readLocalMcpConfig());

      const result = {
        installed: true,
        path: agyPath,
        plugins,
        mcpServers,
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        modes: ['auto', 'accept-edits', 'plan'],
      };
      _agyCache = result;
      _agyCacheAt = Date.now();
      return result;
    })().finally(() => {
      _agyInflight = null;
    });
  }

  if (maxWaitMs > 0) {
    const fastFallback = {
      installed: true,
      path: agyPath,
      plugins: readLocalPluginsFallback(),
      mcpServers: readLocalMcpConfig(),
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      modes: ['auto', 'accept-edits', 'plan'],
    };
    return Promise.race([
      _agyInflight,
      new Promise(resolve => setTimeout(() => resolve(_agyCache || fastFallback), maxWaitMs)),
    ]);
  }
  return _agyInflight;
}

export async function inspectGitWorkspace(workspace) {
  if (!workspace || !fs.existsSync(workspace)) {
    return { isRepo: false, branch: '', changed: [], diffStat: '' };
  }
  const gitBin = whichSync('git') || '/usr/bin/git';
  const branchRes = await runQuick(gitBin, ['rev-parse', '--abbrev-ref', 'HEAD'], 3000, workspace);
  if (!branchRes.ok) return { isRepo: false, branch: '', changed: [], diffStat: '' };
  const [stRes, diffRes] = await Promise.all([
    runQuick(gitBin, ['-c', 'core.quotepath=false', 'status', '--short'], 3000, workspace),
    runQuick(gitBin, ['-c', 'core.quotepath=false', 'diff', '--stat'], 3000, workspace),
  ]);
  const changed = stRes.stdout
    .split('\n')
    .map(l => l.trimEnd())
    .filter(Boolean)
    .slice(0, 40);
  return {
    isRepo: true,
    branch: branchRes.stdout.trim(),
    changed,
    diffStat: diffRes.stdout.trim(),
  };
}

export function getLanAddresses() {
  const ifs = os.networkInterfaces();
  const ips = [];
  for (const list of Object.values(ifs)) {
    for (const info of list || []) {
      if (info.family === 'IPv4' && !info.internal) ips.push(info.address);
    }
  }
  return ips;
}
