export const $ = selector => document.querySelector(selector);
export const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const icon = name => `<svg class="ico" aria-hidden="true"><use href="/icons.svg#${esc(name)}"/></svg>`;
export const baseName = value => value?.split(/[/\\]/).filter(Boolean).pop() || value || 'Workspace';
export const seconds = ms => ms == null ? '—' : (ms / 1000).toFixed(1) + 's';
export const pref = (key, fallback) => localStorage.getItem('agy_host_' + key) ?? fallback;
export const savePref = (key, value) => localStorage.setItem('agy_host_' + key, value);
export const badge = (harness, harnesses) => {
  const h = harnesses[harness];
  const color = /^#[\da-f]{6}$/i.test(h?.color) ? h.color : '#9485cf';
  return `<span class="agent-tag" style="--agent:${color}"><i></i>${esc(h?.short || harness)}</span>`;
};

export async function api(route, method = 'GET', body) {
  const headers = {};
  const token = sessionStorage.getItem('agy_host_token');
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(route, { method, headers, body: JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Host returned ' + response.status);
  return data;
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
    if (!success) throw new Error('Clipboard access is unavailable.');
  }
  notify('Copied to clipboard');
}

export function guarded(action) {
  return (...args) => {
    try { return Promise.resolve(action(...args)).catch(err => notify(err.message)); }
    catch (err) { notify(err.message); }
  };
}
