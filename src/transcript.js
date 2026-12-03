import { HARNESS_META } from './delegation.js';

// Resolve the exact result turn. Forks and downloads carry their own copy even
// if the original child is subsequently continued or removed.
export function resultMessage(store, card) {
  if ('response' in card) return card.response;
  return store.getSession(card.childId)?.messages.find(m => m.id === card.messageId);
}

function snapshotMessages(store, messages) {
  return structuredClone(messages.map(m => !m.delegationResults ? m : {
    ...m, delegationResults: m.delegationResults.map(card => ({ ...card, response: resultMessage(store, card) || null })),
  }));
}

export function forkMessages(store, source, upToMessageId) {
  const end = upToMessageId === undefined ? source.messages.length : source.messages.findIndex(m => m.id === upToMessageId) + 1;
  if (upToMessageId !== undefined && !end) throw new Error('Turn not found in this session.');
  const messages = snapshotMessages(store, source.messages.slice(0, end));
  function freeze(message) {
    if (message.status === 'running') {
      message.status = 'stopped';
      if (message.ts != null) message.durationMs = Math.max(0, Date.now() - message.ts);
    }
    for (const tool of message.tools || []) if (tool.status === 'running') tool.status = 'stopped';
  }
  for (const message of messages) {
    freeze(message);
    for (const card of message.delegationResults || []) {
      if (card.response) freeze(card.response);
      if (card.status === 'running') {
        card.status = 'stopped';
        card.durationMs = card.response?.durationMs ?? null;
      }
    }
    if (message.winner && !messages.some(m => m.adoptedFrom?.noticeId === message.id)) delete message.winner;
  }
  return messages;
}

function markdownTurn(message, depth = 2) {
  const heading = '#'.repeat(depth);
  const speaker = message.role === 'user' ? 'You' : HARNESS_META[message.harness]?.label || message.harness || 'Assistant';
  const meta = [message.status, message.durationMs != null && (message.durationMs / 1000).toFixed(1) + 's'].filter(Boolean);
  const parts = [`${heading} ${speaker}`, meta.join(' · '), message.content];
  for (const file of message.attachments || []) {
    parts.push(`@${file.path}${file.truncated ? ' (excerpt)' : ''}\n\n` + file.content.split('\n').map(line => '    ' + line).join('\n'));
  }
  if (message.approval) {
    const { status, targetMode, note } = message.approval;
    parts.push('Plan approval · ' + status + (status === 'approved' ? ' · ' + targetMode : '') + (note ? '\n\n' + note : ''));
  }
  if (message.adoptedFrom) parts.push(`Adopted from ${message.adoptedFrom.childId} (turn ${message.adoptedFrom.messageId}).`);
  if (message.thoughts) parts.push(`${heading}# Reasoning\n\n${message.thoughts}`);
  if (message.tools?.length) {
    parts.push(`${heading}# Tool steps\n\n` + message.tools.map(t => {
      const timing = t.durationMs == null ? '' : ` · ${t.durationMs} ms`;
      return `- **${t.name}** (${t.status}${timing})${t.summary ? ' — ' + t.summary : ''}`;
    }).join('\n'));
  }
  if (message.delegationResults) {
    parts.push(`${heading}# Delegation results`);
    for (const card of message.delegationResults) {
      if (message.winner?.childId === card.childId) parts.push(`**Adopted winner · ${card.harness}**`);
      parts.push(card.response ? markdownTurn(card.response, depth + 2) : `**${card.harness}** (${card.status})\n\n${card.snippet}`);
    }
  }
  return parts.filter(Boolean).join('\n\n');
}

export function exportTranscript(store, session, format) {
  const messages = snapshotMessages(store, session.messages);
  if (format === 'json') return JSON.stringify({ ...session, messages }, null, 2) + '\n';
  const header = [`# ${session.title}`, `Workspace: ${session.workspace}`, `Harness: ${session.harness}`];
  if (session.parentId) header.push(`Parent session: ${session.parentId}`);
  if (session.forkedFromMessageId) header.push(`Forked at turn: ${session.forkedFromMessageId}`);
  return [...header, ...messages.map(m => markdownTurn(m))].join('\n\n') + '\n';
}
