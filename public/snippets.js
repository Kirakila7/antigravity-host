// The picker and the host enforce the same limits. A local name is a display
// label; it is never resolved as a path on the host.
export const MAX_ATTACHMENTS = 6;
export const SNIPPET_BYTES = 16 * 1024;
export const binaryExtension = /\.(?:png|jpe?g|gif|webp|avif|ico|pdf|zip|gz|bz2|xz|7z|rar|tar|dmg|mp[34]|mov|wav|ogg|woff2?|ttf|otf|exe|dll|dylib|so|o|a|class|pyc|wasm|bin|sqlite3?)$/i;

export function validateSnippet(snippet) {
  const { name, content } = snippet || {};
  if (typeof name !== 'string' || !name.trim() || name.length > 255 ||
      /[/\\\x00-\x1f\x7f]/.test(name) || name === '.' || name === '..') {
    throw new Error('Choose a file with a valid name.');
  }
  if (binaryExtension.test(name) || typeof content !== 'string' || /[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(content)) {
    throw new Error('Choose a UTF-8 text or code file.');
  }
  if (new TextEncoder().encode(content).length > SNIPPET_BYTES) throw new Error('Each snippet must be 16 KiB or smaller.');
  return { name, content };
}

export async function readSnippet(file) {
  if (file.size > SNIPPET_BYTES) throw new Error('Each snippet must be 16 KiB or smaller.');
  const bytes = await file.arrayBuffer();
  let content;
  try { content = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error('Choose a UTF-8 text or code file.'); }
  return validateSnippet({ name: file.name, content });
}
