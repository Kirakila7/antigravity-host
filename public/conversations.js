import { getLanguage, tr } from './i18n.js';
import { $, esc, icon, seconds, baseName, badge, sessionTitle } from './ui.js';
import { renderMarkdown } from './markdown.js';
import { activity, estimateNote, statsText } from './telemetry.js';

let previousTree;
export function renderSessions({ sessions, activeId, workspaces, workspace, harnesses }, view, folded) {
  const ordered = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
  const children = new Map();
  for (const s of ordered) {
    if (!children.has(s.parentId)) children.set(s.parentId, []);
    children.get(s.parentId).push(s);
  }
  function foldButton(key, label, count, glyph) {
    return `<button class="group-title" data-fold="${esc(key)}" aria-expanded="${!folded.has(key)}">
      ${icon('chevron')}${glyph ? icon(glyph) : ''}<span class="ellipsis">${esc(label)}</span><small>${count}</small></button>`;
  }
  function row(s, depth, tree) {
    const kids = tree && children.get(s.id)?.length;
    const foldKey = 'thread:' + s.id;
    const expanded = !folded.has(foldKey);
    const tag = view === 'native' ? baseName(s.workspace) : (harnesses[s.harness]?.short || s.harness);
    const status = s.status === 'running' ? tr('Running') : s.messages.some(m => m.approval?.status === 'pending')
      ? tr('Awaiting approval') : s.unread ? tr('Unread') : '';
    return `<div class="session-row ${activeId === s.id ? 'active' : ''} ${depth ? 'nested' : ''}" style="--depth:${Math.min(depth, 5)}">
      ${kids ? `<button class="tree-toggle" aria-label="${tr('Toggle child sessions')}" data-fold="${esc(foldKey)}" aria-expanded="${expanded}">${icon('chevron')}</button>` : ''}
      <button class="session-link" data-session="${esc(s.id)}" aria-current="${activeId === s.id}" title="${esc(sessionTitle(s))}">
        ${icon(depth || s.parentId ? 'branch' : 'thread')}<span class="session-info"><span class="ellipsis">${esc(sessionTitle(s))}</span><small>${esc(tag)}${status ? ' · ' + status : ''}</small></span>
        ${status ? `<i class="indicator ${s.status === 'running' ? 'running' : 'unread'}" aria-label="${status}"></i>` : ''}</button>
      <button class="row-pin ${s.pinned ? 'is-pinned' : ''}" data-pin="${esc(s.id)}" aria-label="${s.pinned ? tr('Unpin') : tr('Pin')} ${esc(sessionTitle(s))}" aria-pressed="${s.pinned}">${icon('pin')}</button>
      </div>` + (kids && expanded ? children.get(s.id).map(c => row(c, depth + 1, true)).join('') : '');
  }
  function group(key, label, entries, glyph, tree = false, empty = '') {
    return `<section class="session-group">${foldButton(key, label, entries.length, glyph)}
      ${folded.has(key) ? '' : entries.map(s => row(s, 0, tree)).join('') || `<p class="tree-empty">${esc(empty)}</p>`}</section>`;
  }
  let html = '';
  if (view === 'native') {
    const running = ordered.filter(s => s.status === 'running');
    const pinned = ordered.filter(s => s.pinned && s.status !== 'running');
    const recent = ordered.filter(s => !s.pinned && s.status !== 'running');
    if (running.length) html += group('running', tr('Running'), running, 'activity');
    if (pinned.length) html += group('pinned', tr('Pinned'), pinned, 'pin');
    html += group('recent', tr('Recent'), recent, '', false, tr('No recent conversations'));
  } else {
    const pinned = ordered.filter(s => s.pinned);
    if (pinned.length) html += group('pinned', tr('Pinned'), pinned, 'pin');
    const ids = new Set(ordered.map(s => s.id));
    for (const ws of new Set([workspace, ...workspaces, ...ordered.map(s => s.projectWorkspace || s.workspace)].filter(Boolean))) {
      const roots = ordered.filter(s => (s.projectWorkspace || s.workspace) === ws && !ids.has(s.parentId));
      html += group('ws:' + ws, baseName(ws), roots, 'folder', true, tr('No sessions yet'));
    }
  }
  if (previousTree !== html) {
    $('#sessionList').innerHTML = html;
    previousTree = html;
  }
}

export function toolRows(tools) {
  return tools.map(t => {
    const verb = /read|view|open|cat_file/i.test(t.name) ? 'Read' : /edit|write|replace|patch/i.test(t.name) ? 'Edit'
      : /run|exec|test|terminal|command/i.test(t.name) ? 'Run' : 'Inspect';
    const glyph = { Read: 'book', Edit: 'edit', Run: 'terminal', Inspect: 'search' }[verb];
    return `<div class="tool-step">${icon(glyph)}<b>${tr(verb)}</b><code title="${esc(t.name)}">${esc(t.summary || t.name)}</code>
      <span class="status-pill ${esc(t.status)}">${esc(tr(t.status))}</span><small>${t.durationMs != null ? esc(t.durationMs) + ' ms' : '—'}</small></div>`;
  }).join('');
}

function resultCards(results, harnesses, sessions) {
  return results.map(r => {
    const exists = sessions.some(s => s.id === r.childId);
    return `<div class="result-card"><div class="result-top">${badge(r.harness, harnesses)}
      <span class="status-pill ${esc(r.status)}">${esc(tr(r.status))}</span><small>${seconds(r.durationMs)}</small></div>
      ${r.snippet ? `<p>${esc(r.snippet)}</p>` : ''}
      <button data-jump-thread="${esc(r.childId)}" ${exists ? '' : 'disabled'}>${exists ? tr('Jump to thread') : tr('Thread removed')} ${icon('arrow')}</button></div>`;
  }).join('');
}

const showcases = [
  ['arena', 'studio', '3-Agent #arena Compare', 'Compare three answers, then adopt one.'],
  ['plan', 'lock', 'Plan → Mobile Approve Gate', 'Draft a plan for approval on any paired device.'],
  ['worktrees', 'branch', '#claude #codex in Isolated Worktrees', 'Give each agent a separate Git branch.'],
  ['review', 'book', 'Review @README.md / /review', 'Run a review with the file attached.'],
];

function welcome(session, workspace) {
  const project = '<strong>' + esc(baseName(session?.workspace || workspace)) + '</strong>';
  return `<div class="welcome"><div class="orbit" aria-hidden="true"><i></i><i></i><img src="/mark.svg" alt=""></div>
    <h2><span class="studio-only">${tr('Start a session')}</span><span class="native-only">${tr('Start a conversation')}</span></h2>
    <p>${tr('Work in {workspace} with your agent team.', { workspace: project })}</p>
    <div class="showcase-grid">${showcases.map(([id, glyph, title, detail]) =>
      `<button type="button" data-showcase="${id}"><span class="showcase-icon">${icon(glyph)}</span>
        <strong>${tr(title)}</strong><small>${tr(detail)}</small>${icon('arrow')}</button>`).join('')}</div></div>`;
}

function approvalCard(approval, busy) {
  const { status, targetMode, reason, note } = approval;
  const pending = status === 'pending';
  const title = pending ? tr('Plan ready for approval') : status === 'approved'
    ? tr('Approved · {mode}', { mode: tr(targetMode === 'accept-edits' ? 'Accept Edits' : 'Auto') })
    : reason === 'revision' ? tr('Revision requested') : tr('Plan rejected');
  const disabled = busy ? 'disabled' : '';
  return `<section class="approval-card ${esc(status)}" aria-label="${tr('Plan approval')}">
    <h3>${icon(pending ? 'lock' : status === 'approved' ? 'check' : 'book')}${esc(title)}</h3>
    ${note ? '<p>' + esc(note) + '</p>' : ''}
    ${pending ? `<div class="approval-actions"><button data-plan-action="auto" class="primary" ${disabled}>${icon('check')}${tr('Approve & Run (Auto)')}</button>
      <button data-plan-action="accept-edits" class="secondary" ${disabled}>${tr('Approve (Accept Edits)')}</button>
      <button data-plan-action="revise" ${disabled}>${tr('Revise Plan')}</button><button data-plan-action="reject">${tr('Dismiss / Reject')}</button></div>` : ''}
    </section>`;
}

// Keep DOM identity during streaming so selection, reasoning disclosures and scroll survive mode switches.
export function createTimeline(state) {
  const host = $('#messages');
  const entries = $('#entries');
  const nodes = new Map();
  const scrollPositions = new Map();
  let threadKey, turns = [], frame = 0;
  function markTurn() {
    frame = 0;
    if (!turns.length || document.documentElement.dataset.view !== 'studio') return;
    const top = host.getBoundingClientRect().top + 24;
    let index = 0, high = turns.length - 1;
    while (index < high) {
      const middle = Math.ceil((index + high) / 2);
      if (nodes.get(turns[middle].id).el.getBoundingClientRect().top <= top) index = middle;
      else high = middle - 1;
    }
    const list = $('#turnButtons');
    const current = list.children[index];
    if (current && current.getAttribute('aria-current') !== 'true') {
      list.querySelector('[aria-current]')?.removeAttribute('aria-current');
      current.setAttribute('aria-current', 'true');
      if (current.offsetLeft < list.scrollLeft || current.offsetLeft + current.offsetWidth > list.scrollLeft + list.clientWidth) {
        list.scrollLeft = current.offsetLeft - list.clientWidth / 2;
      }
    }
  }
  host.addEventListener('scroll', () => { if (!frame) frame = requestAnimationFrame(markTurn); }, { passive: true });
  function metrics(m, stats = activity(m, state.sessions)) {
    const label = nodes.get(m.id)?.el.querySelector('.turn-stats');
    const text = statsText(stats, m.role !== 'user');
    if (label && label.textContent !== text) label.textContent = text;
  }
  function sync(session, dirtyIds = null) {
    const nextKey = session?.id || 'empty:' + state.workspace;
    const switched = nextKey !== threadKey;
    const following = host.scrollHeight - host.clientHeight - host.scrollTop < 48;
    if (switched) {
      scrollPositions.set(threadKey, following ? Infinity : host.scrollTop);
      threadKey = nextKey;
      nodes.clear();
      entries.replaceChildren();
    }
    const messages = session?.messages || [];
    if (!dirtyIds && nodes.size) {
      const present = new Set(messages.map(m => m.id));
      for (const [id, node] of nodes) if (!present.has(id)) { node.el.remove(); nodes.delete(id); }
    }
    if (!messages.length) {
      entries.innerHTML = welcome(session, state.workspace);
    } else {
      if (!nodes.size) entries.replaceChildren();
      const updates = dirtyIds && !switched
        ? [...dirtyIds].map(id => messages.at(-1).id === id ? messages.at(-1) : messages.find(m => m.id === id)).filter(Boolean)
        : messages;
      for (const m of updates) {
        let node = nodes.get(m.id);
        if (!node) {
          const el = document.createElement('article');
          el.dataset.mid = m.id;
          el.className = 'msg ' + (m.role === 'user' ? 'user' : 'assistant');
          el.innerHTML = `<header class="msg-head"><strong></strong><small></small></header>
            <details class="thought" hidden><summary></summary><div></div></details>
            <div class="tool-steps"></div><div class="msg-body"></div><div class="approval-slot"></div><div class="attached-files"></div><div class="result-list"></div>
            <footer class="turn-foot"><small class="turn-stats"></small>
              <span class="fork-actions"><button data-fork="${esc(m.id)}"></button>
                <button data-fork-harness="${esc(m.id)}">${icon('down')}</button></span></footer>`;
          entries.append(el);
          node = { el };
          nodes.set(m.id, node);
        }
        const el = node.el;
        const languageChanged = node.language !== getLanguage();
        if (languageChanged) {
          node.language = getLanguage();
          el.querySelector('.turn-stats').title = tr(estimateNote);
          const fork = el.querySelector('[data-fork-harness]');
          fork.setAttribute('aria-label', tr('Fork with another harness'));
          fork.title = tr('Fork with another harness');
          el.querySelector('[data-fork]').innerHTML = icon('branch') + tr('Fork from here');
          el.querySelector('strong').innerHTML = m.role === 'user' ? tr('You') : badge(m.harness, state.harnesses) +
            (m.adoptedFrom ? '<span class="winner-label">' + tr('Adopted winner') + '</span>' : '');
          if (m.attachments?.length) el.querySelector('.attached-files').innerHTML = m.attachments.map(f =>
            `<span title="${esc(f.path)}">${icon('file')}<code class="ellipsis">@${esc(f.path)}</code></span>`).join('');
        }
        if (languageChanged || node.status !== m.status) {
          node.status = m.status;
          el.querySelector('header small').textContent = m.status === 'running' ? tr('Streaming…') :
            new Date(m.ts).toLocaleTimeString(getLanguage(), { hour: '2-digit', minute: '2-digit' });
        }
        if (m.thoughts) {
          const thought = el.querySelector('details');
          thought.hidden = false;
          thought.querySelector('summary').textContent = m.thoughtDurationMs != null ? tr('Thought for {duration}', { duration: seconds(m.thoughtDurationMs) })
            : m.status === 'running' ? tr('Thinking…') : tr('Thought');
          if (node.thoughts !== m.thoughts) {
            thought.querySelector('div').textContent = m.thoughts;
            node.thoughts = m.thoughts;
          }
        }
        const tools = JSON.stringify(m.tools || []);
        if (languageChanged || node.tools !== tools) {
          el.querySelector('.tool-steps').innerHTML = toolRows(m.tools || []);
          node.tools = tools;
        }
        const content = m.content || (m.status === 'running' && !m.thoughts ? tr('Thinking…') : '');
        if (content !== node.content || (languageChanged && m.delegationResults)) {
          el.querySelector('.msg-body').innerHTML = m.delegationResults
            ? `<div class="delegation-heading"><strong>${tr('Parallel delegation')}</strong><button class="compare-btn" data-compare="${esc(m.id)}" title="${tr('Compare these answers and add available arena harnesses')}">${icon('studio')}${tr('Compare side-by-side')}</button></div>`
            : renderMarkdown(content);
          node.content = content;
        }
        if (m.delegationResults) {
          el.querySelector('.result-list').innerHTML = resultCards(m.delegationResults, state.harnesses, state.sessions);
        }
        if (m.approval) {
          const busy = session.status === 'running' || session.worktree?.released;
          const card = approvalCard(m.approval, busy);
          if (node.approval !== card) { el.querySelector('.approval-slot').innerHTML = card; node.approval = card; }
        }
        metrics(m);
      }
    }
    if (!dirtyIds || switched) {
      turns = messages.filter(m => m.role === 'user');
      $('#turnNavigator').hidden = !turns.length;
      $('#turnButtons').innerHTML = turns.map((m, i) => `<button data-mid-link="${esc(m.id)}" title="${esc(m.content.slice(0, 140))}" aria-label="${tr('Turn {n}', { n: i + 1 })}">${String(i + 1).padStart(2, '0')}</button>`).join('');
    }
    if (!messages.length) host.scrollTop = 0;
    else if (switched) {
      const pos = scrollPositions.get(nextKey);
      host.scrollTop = Number.isFinite(pos) ? pos : host.scrollHeight;
    } else if (following) host.scrollTop = host.scrollHeight;
    markTurn();
  }
  function jump(id) {
    const el = nodes.get(id)?.el;
    if (el) {
      host.scrollTop += el.getBoundingClientRect().top - host.getBoundingClientRect().top - 12;
      el.animate?.([{ opacity: .55 }, { opacity: 1 }], { duration: 350 });
      markTurn();
    }
  }
  return { sync, jump, markTurn, metrics };
}
