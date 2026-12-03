import { tr } from './i18n.js';
import { $, esc, icon, api, baseName, guarded, sessionTitle } from './ui.js';

export function createPalette(state, actions, chooseSession, chooseWorkspace, chooseHarness) {
  const dialog = $('#palette'), query = $('#paletteQuery'), list = $('#paletteList');
  let results = [], index = 0, revision = 0, timer;

  function move(next, scroll = true) {
    index = Math.max(0, Math.min(next, results.length - 1));
    for (const [i, btn] of [...list.querySelectorAll('[role=option]')].entries()) {
      btn.setAttribute('aria-selected', String(i === index));
      if (i === index) {
        query.setAttribute('aria-activedescendant', btn.id);
        if (scroll) btn.scrollIntoView({ block: 'nearest' });
      }
    }
  }
  function draw(items, pending) {
    results = items;
    let group = '';
    list.innerHTML = items.map((r, i) => {
      const heading = r.group !== group ? `<div class="result-group" role="presentation">${esc(r.group)}</div>` : '';
      group = r.group;
      return heading + `<button type="button" role="option" id="option-${i}" tabindex="-1" data-index="${i}">${icon(r.glyph)}<span><strong>${esc(r.label)}</strong>${r.detail ? `<small>${esc(r.detail)}</small>` : ''}</span>${icon('arrow')}</button>`;
    }).join('') || `<p class="no-results">${pending ? tr('Searching…') : tr('No matching results')}</p>`;
    query.removeAttribute('aria-activedescendant');
    move(0, false);
  }
  function search() {
    const current = ++revision, q = query.value.trim().toLowerCase();
    clearTimeout(timer);
    const local = actions().filter(a => (a.label + ' ' + (a.keywords || '')).toLowerCase().includes(q))
      .map(a => ({ ...a, group: tr('Actions') }));
    for (const h of Object.values(state.harnesses)) {
      if (q && ('#' + h.id + ' ' + h.label).toLowerCase().includes(q)) {
        local.push({ group: tr('Harnesses'), glyph: 'hash', label: '#' + h.id, detail: h.label, run: () => chooseHarness(h.id) });
      }
    }
    const session = s => ({ group: tr('Sessions'), glyph: 'thread', label: sessionTitle(s), detail: baseName(s.workspace), run: () => chooseSession(s.id) });
    const workspace = w => ({ group: tr('Workspaces'), glyph: 'folder', label: baseName(w), detail: w, run: () => chooseWorkspace(w) });
    if (!q) {
      draw([...local, ...state.sessions.slice(0, 5).map(session), ...state.workspaces.map(workspace)]);
      return;
    }
    draw(local, true);
    timer = setTimeout(guarded(async () => {
      const found = await api('/api/search?' + new URLSearchParams({ q }));
      if (current !== revision || !dialog.open) return;
      draw([...local, ...found.sessions.map(session), ...found.messages.map(m => ({
        group: tr('Messages'), glyph: 'search', label: m.snippet, detail: m.title, run: () => chooseSession(m.sessionId, m.messageId),
      })), ...found.workspaces.map(workspace)]);
    }), 100);
  }
  async function pick(i) {
    const item = results[i];
    if (!item) return;
    dialog.close();
    await item.run();
  }
  query.oninput = search;
  query.onkeydown = guarded(async e => {
    if (e.isComposing) return;
    if (['ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)) {
      e.preventDefault();
      if (e.key === 'Enter') return pick(index);
      move(index + (e.key === 'ArrowDown' ? 1 : -1));
    }
  });
  list.onclick = guarded(async e => {
    const btn = e.target.closest('[data-index]');
    if (btn) await pick(Number(btn.dataset.index));
  });
  dialog.addEventListener('close', () => { clearTimeout(timer); revision++; });
  return { refresh() { if (dialog.open) search(); }, open() {
    if (!dialog.open) dialog.showModal();
    query.value = '';
    search();
    query.focus();
  } };
}
