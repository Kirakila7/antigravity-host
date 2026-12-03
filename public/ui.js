import { tr } from './i18n.js';

export const $ = selector => document.querySelector(selector);
export const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const icon = name => `<svg class="ico" aria-hidden="true"><use href="/icons.svg#${esc(name)}"/></svg>`;
export const baseName = value => value?.split(/[/\\]/).filter(Boolean).pop() || value || tr('Workspace');
export const seconds = ms => ms == null ? '—' : (ms / 1000).toFixed(1) + 's';
export const pref = (key, fallback) => localStorage.getItem('agy_host_' + key) ?? fallback;
export const savePref = (key, value) => localStorage.setItem('agy_host_' + key, value);
export const sessionTitle = s => s.title === 'New Antigravity Session' && !s.messages?.length ? tr('New Antigravity Session') : s.title;
export const badge = (harness, harnesses) => {
  const h = harnesses[harness];
  const color = /^#[\da-f]{6}$/i.test(h?.color) ? h.color : '#9485cf';
  return `<span class="agent-tag" style="--agent:${color}"><i></i>${esc(h?.short || harness)}</span>`;
};

export async function hostResponse(route, method, body, accept = 'application/json') {
  const headers = { Accept: accept };
  const token = sessionStorage.getItem('agy_host_token');
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(route, { method, headers, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(tr((await response.json()).error || 'Host returned ' + response.status));
  return response;
}

export async function api(route, method = 'GET', body) {
  return (await hostResponse(route, method, body)).json();
}

export async function downloadTranscript(sessionId, format) {
  const response = await hostResponse('/api/sessions/' + sessionId + '/export?format=' + format, 'GET');
  const filename = response.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1] || 'conversation.' + format;
  const nativeSave = window.webkit?.messageHandlers?.saveTranscript;
  if (nativeSave) return nativeSave.postMessage({ filename, text: await response.text() });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(await response.blob());
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
}

let toastTimer;
export function notify(message) {
  clearTimeout(toastTimer);
  $('#toast').textContent = message;
  $('#toast').hidden = false;
  toastTimer = setTimeout(() => { $('#toast').hidden = true; }, 4200);
}

// LAN pairing is often plain HTTP, where navigator.clipboard is unavailable.
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const prev = document.activeElement;
    const field = document.createElement('textarea');
    field.className = 'copy-field';
    field.value = text;
    (document.querySelector('dialog[open]') || document.body).append(field);
    field.select();
    const success = document.execCommand('copy');
    field.remove();
    prev?.focus({ preventScroll: true });
    if (!success) throw new Error(tr('Clipboard access is unavailable.'));
  }
  notify(tr('Copied to clipboard'));
}

export function guarded(action) {
  return (...args) => {
    try { return Promise.resolve(action(...args)).catch(err => notify(err.message)); }
    catch (err) { notify(err.message); }
  };
}
