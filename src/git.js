import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

const DIFF_LIMIT = 512 * 1024;
const PREVIEW_LIMIT = 64 * 1024;

function git(cwd, args, timeout = 5000) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[key];
  return new Promise((resolve, reject) => {
    execFile('git', ['-c', 'core.quotepath=false', '--literal-pathspecs', ...args], {
      cwd, env, timeout, maxBuffer: DIFF_LIMIT, encoding: 'buffer',
    }, (error, stdout) => {
      const truncated = error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      if (error && !truncated) return reject(error);
      resolve({ text: stdout.toString('utf8'), truncated });
    });
  });
}

async function gitText(cwd, args, timeout) {
  const result = await git(cwd, args, timeout);
  if (result.truncated) throw new Error('Git output exceeded the host limit.');
  return result.text;
}

async function repository(workspace) {
  if (typeof workspace !== 'string' || !workspace.trim()) throw new Error('A Git workspace directory is required.');
  const cwd = await fs.realpath(workspace);
  if (!(await fs.stat(cwd)).isDirectory()) throw new Error('Expected a workspace directory.');
  let paths;
  try {
    paths = await gitText(cwd, ['rev-parse', '--is-inside-work-tree', '--path-format=absolute', '--git-common-dir']);
  } catch { throw new Error('Workspace is not a Git working tree.'); }
  if (!paths.startsWith('true\n')) throw new Error('Workspace is not a Git working tree.');
  const common = await fs.realpath(paths.slice(5).replace(/\n$/, ''));
  const hash = createHash('sha256').update(common).digest('hex').slice(0, 24);
  return { cwd, common, hash };
}

async function registeredTrees(cwd) {
  const raw = await gitText(cwd, ['worktree', 'list', '--porcelain', '-z']);
  return raw.split('\0\0').filter(Boolean).flatMap(record => {
    const fields = record.split('\0');
    if (fields.includes('bare') || fields.some(v => v === 'prunable' || v.startsWith('prunable '))) return [];
    const branch = fields.find(v => v.startsWith('branch '));
    return [{ path: fields[0].slice('worktree '.length), branch: branch?.slice('branch refs/heads/'.length) || '(detached)' }];
  });
}

// The worktree picker can inspect only another checkout registered to this repository.
export async function resolveGitMember(workspace, candidate) {
  const { cwd, common } = await repository(workspace);
  if (!(await registeredTrees(cwd)).some(tree => tree.path === candidate) || await fs.realpath(candidate) !== candidate ||
      (cwd !== candidate && (await repository(candidate)).common !== common)) {
    throw new Error('Unknown worktree in this repository.');
  }
  return candidate;
}

async function changedFileCount(cwd) {
  const args = ['status', '--porcelain=v1', '-z', '--untracked-files=all'];
  const records = (await gitText(cwd, args)).split('\0');
  let count = 0;
  for (let i = 0; i < records.length - 1; i++) {
    if (/[RC]/.test(records[i].slice(0, 2))) i++; // A rename has a second pathname.
    count++;
  }
  return count;
}

async function managedDirectory(dir, create) {
  if (create) {
    await fs.mkdir(dir, { mode: 0o700 }).catch(err => { if (err.code !== 'EEXIST') throw err; });
  }
  if (!(await fs.lstat(dir)).isDirectory() || await fs.realpath(dir) !== dir) {
    throw new Error('Invalid managed worktree directory.');
  }
}

const validSlug = /^[a-z0-9][a-z0-9-]{0,63}$/;
const receipt = target => path.join(path.dirname(target), '.' + path.basename(target) + '.json');
const stamp = admin => path.join(admin, 'antigravity-host-owner');

async function readOwner(target, common) {
  try {
    if (!(await fs.lstat(receipt(target))).isFile()) return null;
    const owner = JSON.parse(await fs.readFile(receipt(target), 'utf8'));
    if (owner.path !== target || owner.common !== common || !owner.id ||
        path.dirname(owner.admin) !== path.join(common, 'worktrees')) return null;
    // Git can recycle the admin directory name when a checkout is manually
    // removed and recreated at the same path. Only the original has this stamp.
    if (!(await fs.lstat(stamp(owner.admin))).isFile() || await fs.readFile(stamp(owner.admin), 'utf8') !== owner.id) return null;
    return owner;
  } catch { return null; }
}

export class GitWorktrees {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.creating = new Set();
  }

  async root() { return path.join(await fs.realpath(this.dataDir), 'worktrees'); }

  async create(workspace, slug = 'session-' + randomUUID()) {
    if (typeof slug !== 'string' || !validSlug.test(slug)) throw new Error('Invalid worktree slug (use lowercase letters, digits and hyphens).');
    const { cwd, hash, common } = await repository(workspace);
    await gitText(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']).catch(() => { throw new Error('Commit the workspace before creating a worktree.'); });
    const root = await this.root(), dir = path.join(root, hash), target = path.join(dir, slug);
    await managedDirectory(root, true);
    await managedDirectory(dir, true);
    if (await fs.lstat(target).catch(err => { if (err.code !== 'ENOENT') throw err; })) throw new Error('Worktree path already exists.');
    // Reserve the name exclusively. The receipt lives outside the checkout and survives host restarts.
    const owner = await fs.open(receipt(target), 'wx', 0o600);
    this.creating.add(target);
    const branch = 'agy-host/' + slug;
    let added = false;
    try {
      await gitText(cwd, ['worktree', 'add', '-b', branch, '--', target, 'HEAD'], 120_000);
      added = true;
      const admin = (await gitText(target, ['rev-parse', '--absolute-git-dir'])).trimEnd();
      if (path.dirname(admin) !== path.join(common, 'worktrees')) throw new Error('Unexpected worktree registration.');
      const id = randomUUID();
      await fs.writeFile(stamp(admin), id, { flag: 'wx', mode: 0o600 });
      await owner.writeFile(JSON.stringify({ common, admin, id, path: target }));
      return { id, path: target, branch, sourceWorkspace: cwd, managed: true, changedFileCount: await changedFileCount(target).catch(() => null) };
    } catch (err) {
      if (added) await gitText(cwd, ['worktree', 'remove', '--', target], 120_000);
      await fs.unlink(receipt(target));
      throw err;
    } finally {
      await owner.close();
      this.creating.delete(target);
    }
  }

  async list(workspace) {
    const { cwd, hash, common } = await repository(workspace);
    const dir = path.join(await this.root(), hash);
    const trees = await registeredTrees(cwd);
    const current = (await gitText(cwd, ['rev-parse', '--show-toplevel'])).replace(/\n$/, '');
    return Promise.all(trees.map(async tree => {
      const managed = path.dirname(tree.path) === dir && validSlug.test(path.basename(tree.path)) &&
        Boolean(await readOwner(tree.path, common));
      return { ...tree, current: tree.path === current, managed, changedFileCount: await changedFileCount(tree.path).catch(() => null) };
    }));
  }

  async ownedCheckout(target, expectedId) {
    const root = await this.root();
    if (typeof target !== 'string' || !path.isAbsolute(target) || path.normalize(target) !== target ||
        path.dirname(path.dirname(target)) !== root || !validSlug.test(path.basename(target))) {
      throw new Error('Only host-created worktrees inside the managed worktrees directory can be removed.');
    }
    if (this.creating.has(target)) throw new Error('This worktree is being created.');
    await managedDirectory(root, false);
    await managedDirectory(path.dirname(target), false);
    await managedDirectory(target, false);
    const { common, hash } = await repository(target);
    const owner = await readOwner(target, common);
    const admin = (await gitText(target, ['rev-parse', '--absolute-git-dir'])).trimEnd();
    if (!owner || owner.admin !== admin || (expectedId && owner.id !== expectedId) || path.dirname(target) !== path.join(root, hash)) {
      throw new Error('Worktree ownership does not match the registered checkout.');
    }
    if (!(await registeredTrees(target)).some(tree => tree.path === target)) throw new Error('Worktree is not registered with this repository.');
    return common;
  }

  async cleanup(target) {
    const common = await this.ownedCheckout(target);
    if (await gitText(target, ['status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=normal'])) {
      throw new Error('Worktree contains changes. Commit or move your files before cleanup.');
    }
    // Let Git enforce its lock and dirty-tree checks too. Keep the branch and its commits.
    await gitText(common, ['worktree', 'remove', '--', target], 120_000);
    await fs.unlink(receipt(target));
  }
}

// A fresh npx demo can start in an empty folder. Keep the example repository
// under the host's data directory so the user's folder never needs a git init.
export async function demoCheckout(dataDir) {
  const target = path.join(dataDir, 'showcase-project');
  if (await hasCommit(target)) return target;
  const staging = await fs.mkdtemp(path.join(dataDir, '.showcase-'));
  try {
    await gitText(staging, ['init', '-q', '--template=', '-b', 'main']);
    await fs.writeFile(path.join(staging, 'README.md'),
      '# Session notebook\n\nA local notebook for agent conversations. Saved sessions retain their pinned and unread flags.\n');
    await gitText(staging, ['add', '--', 'README.md']);
    await gitText(staging, ['-c', 'user.name=AntigravityHost', '-c', 'user.email=demo@localhost',
      '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Start session notebook']);
    await fs.rename(staging, target).catch(async err => { if (!await hasCommit(target)) throw err; });
    return target;
  } finally { await fs.rm(staging, { recursive: true, force: true }); }
}

export async function hasCommit(cwd) {
  try {
    return (await gitText(cwd, ['rev-parse', '--is-inside-work-tree', '--verify', 'HEAD^{commit}'])).startsWith('true\n');
  } catch { return false; }
}

export async function inspectGitWorkspace(workspace) {
  try {
    const prefix = (await git(workspace, ['rev-parse', '--show-prefix'])).text.replace(/\n$/, '');
    const [status, branch, stat] = await Promise.all([
      git(workspace, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.']),
      git(workspace, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => git(workspace, ['rev-parse', '--short', 'HEAD'])),
      git(workspace, ['diff', '--no-ext-diff', '--stat', '--', '.']),
    ]);
    const records = status.text.split('\0');
    records.pop(); // The last record is empty, or incomplete at the output limit.
    const files = [];
    for (let i = 0; i < records.length; i++) {
      const xy = records[i].slice(0, 2);
      const name = records[i].slice(3);
      const old = /[RC]/.test(xy) ? records[++i] : '';
      if (!name.startsWith(prefix)) continue;
      const file = { path: name.slice(prefix.length), status: xy };
      if (old && old.startsWith(prefix)) file.originalPath = old.slice(prefix.length);
      files.push(file);
    }
    return {
      isRepo: true, branch: branch.text.trim(), files, truncated: status.truncated,
      changed: files.map(f => `${f.status} ${f.originalPath ? f.originalPath + ' -> ' : ''}${f.path}`),
      diffStat: stat.text.trim(),
    };
  } catch {
    return { isRepo: false, branch: '', files: [], changed: [], diffStat: '' };
  }
}

function outside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
}

// Check existing ancestors too: deleted tracked files have no realpath of their own.
async function resolveFile(workspace, file) {
  if (!file || path.isAbsolute(file) || path.win32.isAbsolute(file) || /^[a-z]:/i.test(file) ||
      file.includes('\0') || file.split(/[/\\]/).some(part => part === '..' || part.toLowerCase() === '.git')) {
    throw new Error('Expected a relative file inside this workspace.');
  }
  const root = await fs.realpath(workspace);
  const candidate = path.resolve(root, file);
  if (candidate === root || outside(root, candidate)) throw new Error('File is outside the workspace.');
  let current = root;
  for (const part of path.relative(root, candidate).split(path.sep)) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch(err => {
      if (err.code !== 'ENOENT') throw err;
      return null;
    });
    if (!stat) break;
    if (stat.isSymbolicLink() && outside(root, await fs.realpath(current))) {
      throw new Error('File links outside the workspace.');
    }
  }
  return { root, candidate };
}

async function preview(root, candidate) {
  // Preview an untracked symlink as Git would store it: its link text, never the target's bytes.
  if ((await fs.lstat(candidate)).isSymbolicLink()) return { kind: 'preview', preview: await fs.readlink(candidate), truncated: false };
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
  const handle = await fs.open(candidate, flags);
  try {
    const opened = await handle.stat();
    const real = await fs.realpath(candidate);
    if (outside(root, real)) throw new Error('File is outside the workspace.');
    const checked = await fs.stat(real);
    if (!opened.isFile() || opened.dev !== checked.dev || opened.ino !== checked.ino) throw new Error('File changed during preview.');
    const buffer = Buffer.alloc(PREVIEW_LIMIT + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const bytes = buffer.subarray(0, Math.min(bytesRead, PREVIEW_LIMIT));
    const truncated = bytesRead > PREVIEW_LIMIT;
    if (!bytes.includes(0)) {
      try {
        return { kind: 'preview', preview: new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: truncated }), truncated };
      } catch { /* Non-UTF-8 content has no text preview. */ }
    }
    return { kind: 'binary', preview: '', truncated: false };
  } finally {
    await handle.close();
  }
}

export async function readGitDiff(workspace, file) {
  const { root, candidate } = await resolveFile(workspace, file);
  const fileStat = await fs.lstat(candidate).catch(err => {
    if (err.code !== 'ENOENT') throw err;
    return null; // A deleted tracked file still has a diff.
  });
  if (fileStat && !fileStat.isFile() && !fileStat.isSymbolicLink()) throw new Error('Expected a file.');
  const tracked = await git(root, ['ls-files', '--cached', '--', file]);
  // A staged deletion is no longer in the index. Always check the index diff first.
  const options = ['--no-ext-diff', '--no-textconv', '--no-color', '--', file];
  const staged = await git(root, ['diff', '--cached', ...options]);
  if (!tracked.text && !staged.text) {
    const untracked = await git(root, ['ls-files', '--others', '--exclude-standard', '-z', '--', file]);
    if (!untracked.text) throw new Error('File is not tracked or listed as untracked.');
    return { file, ...await preview(root, candidate) };
  }
  const working = await git(root, ['diff', ...options]);
  return {
    file, kind: 'diff', diff: [staged.text, working.text].filter(Boolean).join('\n'),
    staged: Boolean(staged.text), unstaged: Boolean(working.text),
    truncated: staged.truncated || working.truncated,
  };
}
