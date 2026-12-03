import { getLanguage, tr } from './i18n.js';
import { $, badge, esc, icon, seconds } from './ui.js';
import { renderMarkdown } from './markdown.js';
import { toolRows } from './conversations.js';
import { cardMessage, estimateNote, turnStats } from './telemetry.js';

export function createArena(state, adopt) {
  const dialog = $('#arenaDialog'), grid = $('#arenaGrid');
  const cards = new Map();
  let parentId, noticeId, adopting = false;

  function refresh() {
    if (!dialog.open) return;
    const parent = state.sessions.find(s => s.id === parentId);
    const index = parent?.messages.findIndex(m => m.id === noticeId) ?? -1;
    if (index < 0) { dialog.close(); return; }
    const notice = parent.messages[index];
    const results = notice.delegationResults;
    $('#arenaPrompt').textContent = parent.messages[index - 1]?.content || '';
    $('#arenaProgress').textContent = tr('{count} / {total} finished', { count: results.filter(r => r.status !== 'running').length, total: results.length });
    for (const result of results) {
      const response = cardMessage(result, state.sessions);
      const harness = state.harnesses[result.harness];
      let card = cards.get(result.childId);
      if (!card) {
        const el = document.createElement('article');
        el.className = 'arena-card';
        el.dataset.child = result.childId;
        el.style.setProperty('--agent', /^#[\da-f]{6}$/i.test(harness?.color) ? harness.color : 'var(--accent)');
        el.innerHTML = `<header>${badge(result.harness, state.harnesses)}<h3>${esc(harness?.label || result.harness)}</h3><span class="status-pill"></span></header>
          <dl class="arena-stats"><div><dt></dt><dd></dd></div><div><dt></dt><dd></dd></div><div><dt></dt><dd></dd></div></dl>
          <div class="arena-answer msg-body" tabindex="0"></div>
          <details class="arena-trace" open><summary><span></span> <small></small></summary>
            <p></p><div class="tool-steps"></div></details>
          <button class="adopt-btn" data-adopt="${esc(result.childId)}"></button>`;
        grid.append(el);
        card = { el, stats: [...el.querySelectorAll('dd')], button: el.querySelector('[data-adopt]') };
        cards.set(result.childId, card);
      }
      const { el, button } = card;
      const languageChanged = card.language !== getLanguage();
      if (languageChanged) {
        card.language = getLanguage();
        el.setAttribute('aria-label', tr('{harness} response', { harness: harness?.label || result.harness }));
        el.querySelector('.arena-answer').setAttribute('aria-label', tr('Response'));
        el.querySelector('dl').title = tr(estimateNote);
        el.querySelectorAll('dt').forEach((dt, i) => { dt.textContent = tr(['Elapsed', 'Est. tokens', 'Est. tok/s'][i]); });
        el.querySelector('summary span').textContent = tr('Reasoning & tools');
      }
      const winner = notice.winner?.childId === result.childId;
      el.classList.toggle('adopted', winner);
      const status = el.querySelector('.status-pill');
      status.className = 'status-pill ' + result.status;
      status.textContent = tr(winner ? 'Adopted' : result.status);
      const stats = response && turnStats(response);
      const metrics = [seconds(stats?.elapsed ?? result.durationMs), stats?.tokens.toLocaleString() ?? '—', stats?.speed?.toFixed(1) ?? '—'];
      card.stats.forEach((dd, i) => { if (dd.textContent !== metrics[i]) dd.textContent = metrics[i]; });
      const content = response?.content || result.snippet || (result.status === 'running' ? tr('Waiting for response…') : tr('Response unavailable.'));
      if (card.content !== content) {
        el.querySelector('.arena-answer').innerHTML = renderMarkdown(content);
        card.content = content;
      }
      const thoughts = response?.thoughts || (result.status === 'running' ? tr('Waiting for reasoning…') : tr('No reasoning summary reported.'));
      if (card.thoughts !== thoughts) { el.querySelector('.arena-trace p').textContent = thoughts; card.thoughts = thoughts; }
      el.querySelector('summary small').textContent = String(stats?.tools ?? 0);
      const tools = JSON.stringify(response?.tools || []);
      if (languageChanged || card.tools !== tools) { el.querySelector('.tool-steps').innerHTML = toolRows(response?.tools || []); card.tools = tools; }
      if (languageChanged || card.winner !== winner) {
        button.innerHTML = winner ? `${icon('check')}${tr('Continue in parent')} ${icon('arrow')}` : `${tr('Adopt & Continue Winner')} ${icon('arrow')}`;
        card.winner = winner;
      }
      button.disabled = adopting || (!winner && (Boolean(notice.winner) || parent.status === 'running' || response?.status !== 'done' || !response.content.trim()));
      button.dataset.message = result.messageId;
    }
  }
  grid.onclick = async e => {
    const btn = e.target.closest('[data-adopt]');
    if (!btn || btn.disabled || adopting) return;
    adopting = true;
    refresh();
    try {
      await adopt(parentId, noticeId, btn.dataset.adopt, btn.dataset.message);
      dialog.close();
      $('#promptInput').focus();
    } catch (err) { $('#arenaError').textContent = err.message; }
    finally { adopting = false; refresh(); }
  };
  dialog.addEventListener('close', () => { if (!dialog.open) { cards.clear(); grid.replaceChildren(); } });
  return {
    refresh,
    open(parent, notice) {
      if (parent !== parentId || notice !== noticeId) { cards.clear(); grid.replaceChildren(); }
      parentId = parent;
      noticeId = notice;
      $('#arenaError').textContent = '';
      if (!dialog.open) dialog.showModal();
      refresh();
    },
  };
}
