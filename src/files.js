import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { binaryExtension, MAX_ATTACHMENTS, validateSnippet } from '../public/snippets.js';

const MAX_DEPTH = 8;
const MAX_ENTRIES = 4000;
const MAX_FILES = 400;
const SCAN_BYTES = 32 * 1024 * 1024;
const PREVIEW_BYTES = 64 * 1024;
const EXCERPT_BYTES = 4 * 1024;
const skipped = new Set(['.git', 'node_modules', 'dist', '.ds_store', 'coverage', 'build', 'target', '.next']);
const skipEntry = name => skipped.has(name.toLowerCase()) || /\.(app|dmg)$/i.test(name);
const controls = /[\x00-\x08\x0b\x0e-\x1f\x7f]/;

function checkPath(file) {
  if (typeof file !== 'string' || !file || file.length > 1024 || /[\\\x00-\x1f\x7f]/.test(file) ||
      path.isAbsolute(file) || /^[a-z]:/i.test(file) ||
      file.split('/').some(part => !part || part === '.' || part === '..' || skipEntry(part))) {
    throw new Error('Expected a relative file path inside the workspace.');
  }
  if (binaryExtension.test(file)) throw new Error('Binary files cannot be opened.');
}

// root is the canonical, authorized checkout. Also check the resolved spelling
// so an internal symlink cannot expose a skipped directory or a binary artifact.
async function checkedRealpath(root, relative) {
  checkPath(relative);
  const real = await fs.realpath(path.join(root, relative));
  const inside = path.relative(root, real);
  checkPath(inside.split(path.sep).join('/'));
  return real;
}

function decode(decoder, bytes, partial) {
  let text;
  try { text = decoder.decode(bytes, { stream: partial }); }
  catch { throw new Error('Expected a UTF-8 text file.'); }
  if (controls.test(text)) throw new Error('Binary files cannot be opened.');
  return text;
}

async function readText(root, relative, limit, budget, signal) {
  const real = await checkedRealpath(root, relative);
  const before = await fs.stat(real);
  if (!before.isFile()) throw new Error('Choose a regular text file.');
  if (budget) {
    if (before.size > budget.left) { budget.truncated = true; return null; }
    budget.left -= before.size;
  }
  const handle = await fs.open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    const checked = await fs.stat(await checkedRealpath(root, relative));
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
        opened.dev !== checked.dev || opened.ino !== checked.ino || opened.size !== before.size) {
      throw new Error('File changed while opening. Try again.');
    }
    // Validate the entire file, keeping only the requested prefix in memory.
    const buffer = Buffer.alloc(Math.min(opened.size, PREVIEW_BYTES));
    const prefix = Buffer.alloc(Math.min(opened.size, limit));
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let offset = 0, breaks = 0, last = '';
    while (offset < opened.size) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, opened.size - offset), offset);
      if (!bytesRead) throw new Error('File changed while reading. Try again.');
      if (offset < prefix.length) buffer.copy(prefix, offset, 0, Math.min(bytesRead, prefix.length - offset));
      offset += bytesRead;
      const chunk = decode(decoder, buffer.subarray(0, bytesRead), offset < opened.size);
      if (!budget && chunk) {
        breaks += chunk.match(/\r\n|[\n\r]/g)?.length || 0;
        if (last === '\r' && chunk[0] === '\n') breaks--; // CRLF can span two reads.
        last = chunk.at(-1);
      }
    }
    const after = await handle.stat();
    if (after.size !== opened.size || after.ctimeMs !== opened.ctimeMs) throw new Error('File changed while reading. Try again.');
    if (budget) return true;
    const truncated = opened.size > limit;
    const lineCount = breaks + (last && last !== '\n' && last !== '\r' ? 1 : 0);
    return { path: relative, size: opened.size, lineCount, truncated,
      content: decode(new TextDecoder('utf-8', { fatal: true }), prefix, truncated) };
  } finally { await handle.close(); }
}

export function readWorkspaceFile(root, file, signal) {
  return readText(root, file, PREVIEW_BYTES, null, signal);
}

function matchRank(file, query) {
  if (!query) return 0;
  const lower = file.toLowerCase();
  if (path.posix.basename(lower).startsWith(query)) return 0;
  if (lower.includes(query)) return 1;
  let index = 0;
  for (const char of query) {
    index = lower.indexOf(char, index);
    if (index < 0) return -1;
    index++;
  }
  return 2;
}

export async function listWorkspaceFiles(root, query = '', signal) {
  const q = query.trim().toLowerCase().slice(0, 256);
  const matches = [], directories = [{ dir: '', depth: 0 }];
  const budget = { left: SCAN_BYTES, truncated: false };
  let visited = 0;
  scan: for (const { dir, depth } of directories) {
    const target = dir ? await checkedRealpath(root, dir).catch(() => null) : root;
    if (!target || target !== path.join(root, dir)) continue; // Never traverse directory symlinks.
    const folder = await fs.opendir(target).catch(err => { if (!dir) throw err; });
    if (!folder) continue;
    for await (const entry of folder) {
      signal?.throwIfAborted();
      if (++visited > MAX_ENTRIES || matches.length === MAX_FILES) { budget.truncated = true; break scan; }
      if (skipEntry(entry.name)) continue;
      const file = dir ? dir + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH) directories.push({ dir: file, depth: depth + 1 });
        else budget.truncated = true;
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        const rank = matchRank(file, q);
        if (rank < 0 || binaryExtension.test(file)) continue;
        // Entries can disappear, change type, or be unreadable during a walk.
        if (await readText(root, file, 0, budget, signal).catch(() => false)) matches.push({ file, rank });
      }
    }
  }
  matches.sort((a, b) => a.rank - b.rank || a.file.localeCompare(b.file));
  return { files: matches.map(m => m.file), truncated: budget.truncated };
}

// Explicit attachments and typed @paths share the same reader as the inspector.
// An unmatched bare @handle stays ordinary prose. Quoted paths support spaces.
export async function captureAttachments(resolveRoot, prompt, attachments = [], inherited = [], snippets = []) {
  if (!Array.isArray(attachments) || attachments.length > MAX_ATTACHMENTS) throw new Error('Attach up to six workspace files.');
  if (!Array.isArray(snippets) || snippets.length > MAX_ATTACHMENTS) throw new Error('Attach up to six files per turn.');
  const paths = new Map();
  for (const file of attachments) { checkPath(file); paths.set(file, true); }
  for (const match of prompt.matchAll(/(?:^|\s)@(?:"((?:[^"\\]|\\.)+)"|([^\s`"'<>()[\]{},;!?]+))/gu)) {
    const file = match[1] === undefined ? match[2].replace(/\.$/, '') : JSON.parse('"' + match[1] + '"');
    if (file && !paths.has(file)) paths.set(file, match[1] !== undefined || /[./\\]/.test(file));
  }
  if (!paths.size && !snippets.length) return inherited;
  if (paths.size > MAX_ATTACHMENTS) throw new Error('Attach up to six workspace files.');
  // A dropped file and an @file can have the same basename and different bytes.
  const key = f => (f.source === 'local' ? 'local:' : 'workspace:') + f.path;
  const captured = new Map(inherited.map(f => [key(f), f]));
  for (const snippet of snippets) {
    const { name, content } = validateSnippet(snippet);
    const file = { path: name, source: 'local', content, size: Buffer.byteLength(content), truncated: false };
    captured.set(key(file), file);
  }
  const root = paths.size && await resolveRoot();
  for (const [file, required] of paths) {
    try { captured.set('workspace:' + file, await readText(root, file, EXCERPT_BYTES)); }
    catch (err) {
      if (!required && err.code === 'ENOENT') continue;
      throw new Error(`@${file}: ${err.code === 'ENOENT' ? 'File not found in this workspace.' : err.message}`);
    }
  }
  if (captured.size > MAX_ATTACHMENTS) throw new Error('Attach up to six files per turn.');
  return [...captured.values()];
}

export function withAttachments(prompt, files) {
  if (!files?.length) return prompt;
  const excerpts = files.map(f => [
    (f.source === 'local' ? 'Local snippet ' : 'File ') + JSON.stringify(f.path) + (f.truncated ? ' (excerpt)' : ''),
    f.content,
  ].join('\n'));
  const heading = files.some(f => f.source === 'local') ? '[Attached files]' : '[Attached workspace files]';
  return [prompt, heading, ...excerpts, '[End attached files]'].join('\n\n');
}
