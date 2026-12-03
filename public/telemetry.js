import { tr } from './i18n.js';
import { seconds } from './ui.js';

export const estimateNote = 'Answer and reasoning characters. Tokens are estimated at four characters per token. Speed uses total elapsed time.';
const counts = new WeakMap();

export function turnStats(message, now = Date.now()) {
  let count = counts.get(message);
  if (!count || count.content !== message.content || count.thoughts !== message.thoughts) {
    let chars = 0;
    for (const text of [message.content || '', message.thoughts || '']) for (const _ of text) chars++;
    count = { content: message.content, thoughts: message.thoughts, chars };
    counts.set(message, count);
  }
  const running = message.status === 'running';
  const elapsed = running && message.ts != null ? Math.max(0, now - message.ts) : message.durationMs ?? null;
  const tokens = Math.ceil(count.chars / 4);
  return { running, elapsed, chars: count.chars, tokens, tools: message.tools?.length || 0, speed: elapsed > 0 ? tokens * 1000 / elapsed : null };
}

export function cardMessage(card, sessions) {
  if ('response' in card) return card.response;
  return sessions.find(s => s.id === card.childId)?.messages.find(m => m.id === card.messageId);
}

export function activity(message, sessions, now = Date.now()) {
  if (!message.delegationResults) return turnStats(message, now);
  let first = Infinity, last = 0, running = false, tools = 0, tokens = 0, chars = 0;
  for (const card of message.delegationResults) {
    const response = cardMessage(card, sessions);
    if (!response) continue;
    const stats = turnStats(response, now);
    running ||= stats.running;
    tools += stats.tools;
    tokens += stats.tokens;
    chars += stats.chars;
    if (response.ts != null && stats.elapsed != null) {
      first = Math.min(first, response.ts);
      last = Math.max(last, response.ts + stats.elapsed);
    }
  }
  return { running, elapsed: Number.isFinite(first) ? last - first : null, tools, tokens, chars };
}

export function statsText(stats, showTools = true) {
  return [stats.elapsed != null && seconds(stats.elapsed), showTools && tr(stats.tools === 1 ? '{n} tool' : '{n} tools', { n: stats.tools }),
    `≈${stats.tokens.toLocaleString()} tok`, tr('{n} chars', { n: stats.chars.toLocaleString() })].filter(Boolean).join(' · ');
}
