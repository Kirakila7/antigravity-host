import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

const DIFF_LIMIT = 512 * 1024;
const PREVIEW_LIMIT = 64 * 1024;

function git(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-c', 'core.quotepath=false', '--literal-pathspecs', ...args], {
      cwd, timeout: 5000, maxBuffer: DIFF_LIMIT, encoding: 'buffer',
    }, (error, stdout) => {
      const truncated = error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      if (error && !truncated) return reject(error);
      resolve({ text: stdout.toString('utf8'), truncated });
    });
  });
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
