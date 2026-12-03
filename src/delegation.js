/**
 * `#` Parallel Delegation & Cross-Harness Handoff engine.
 *
 * Examples:
 *   "#claude review the auth refactor diff"        -> spawns child session on `claude`
 *   "#codex write unit tests for src/store.js"     -> spawns child session on `codex`
 *   "#grok check 2026 MCP spec changes"            -> spawns child session on `grok`
 *   "#claude #codex audit security in parallel"    -> spawns TWO parallel child sessions!
 *   "#arena compare implementation plans"         -> compares the top installed harnesses
 */

import { withAttachments } from './files.js';

export const HARNESS_ALIASES = {
  agy: 'agy',
  antigravity: 'agy',
  gemini: 'gemini',
  claude: 'claude',
  'claude-code': 'claude',
  cc: 'claude',
  codex: 'codex',
  openai: 'codex',
  grok: 'grok',
  muse: 'muse',
  dsh: 'dsh',
  deepseek: 'dsh',
  demo: 'demo',
};

export const HARNESS_META = {
  agy: { id: 'agy', label: 'Antigravity', short: 'AGY', color: '#7c5cff', cli: 'agy', primary: true },
  claude: { id: 'claude', label: 'Claude Code', short: 'Claude', color: '#de6c3e', cli: 'claude' },
  codex: { id: 'codex', label: 'OpenAI Codex', short: 'Codex', color: '#10a37f', cli: 'codex' },
  gemini: { id: 'gemini', label: 'Gemini CLI', short: 'Gemini', color: '#4285f4', cli: 'gemini' },
  grok: { id: 'grok', label: 'Grok Build', short: 'Grok', color: '#1d9bf0', cli: 'grok' },
  muse: { id: 'muse', label: 'Muse Code', short: 'Muse', color: '#0081fb', cli: 'muse' },
  dsh: { id: 'dsh', label: 'DeepSeek DSH', short: 'DSH', color: '#3f78cc', cli: 'dsh' },
  demo: { id: 'demo', label: 'Demo Simulator', short: 'Demo', color: '#8a8479', cli: null },
};

/**
 * Parse leading `#harness` directives from a prompt.
 * Only consume leading directives. Keep line breaks and indentation in the task itself.
 */
export function parseDelegation(input) {
  const raw = String(input || '').trim();
  const targets = [];
  let rest = raw, arena = false;
  while (rest.startsWith('#')) {
    const tag = rest.match(/^#([\w-]+)(?=\s|$)/);
    if (!tag) break;
    const key = tag[1].toLowerCase();
    if (key === 'arena') arena = true;
    else if (Object.hasOwn(HARNESS_ALIASES, key)) {
      if (!targets.includes(HARNESS_ALIASES[key])) targets.push(HARNESS_ALIASES[key]);
    } else break;
    rest = rest.slice(tag[0].length).trimStart();
  }
  return { targets, cleanPrompt: arena ? rest : rest || raw, isDelegation: arena || targets.length > 0, ...(arena && { arena }) };
}

export function arenaTargets(harnesses, demo = false) {
  if (demo) return ['agy', 'claude', 'codex'];
  return Object.keys(HARNESS_META).filter(id => id !== 'demo' && harnesses[id]?.installed).slice(0, 3);
}

// A fork must start a new provider conversation. An adopted answer also lives in
// the host transcript, outside the parent's previous provider conversation.
export function continuationPrompt(session, prompt) {
  const messages = session.messages || [];
  if (!messages.length || !(session.forkedFromMessageId || session.worktree || messages.some(m => m.adoptedFrom))) return prompt;
  const history = messages.map(m => {
    const speaker = m.role === 'user' ? 'User' : HARNESS_META[m.harness]?.label || 'Assistant';
    const cards = (m.delegationResults || []).map(r => `[${r.harness} · ${r.status}] ${r.snippet}`);
    const content = withAttachments(m.expandedPrompt ?? m.content, m.attachments);
    return [`[${speaker}${m.adoptedFrom ? ' · adopted winner' : ''}]\n${content}`, ...cards].join('\n');
  });
  return ['[AntigravityHost conversation history]', ...history, '[Current user request]', prompt].join('\n\n');
}

/**
 * Build a crisp cross-harness Handoff prompt transferring context from source session
 * to another agent harness without losing workspace progress.
 */
export function buildHandoffPrompt(sourceSession, targetHarness, userNote = '') {
  const srcMeta = HARNESS_META[sourceSession.harness] || { label: sourceSession.harness };
  const dstMeta = HARNESS_META[targetHarness] || { label: targetHarness };
  const recent = (sourceSession.messages || []).slice(-6);
  const transcript = recent
    .map(m => `[${m.role === 'user' ? 'User' : (HARNESS_META[m.harness]?.label || m.harness)}]: ${m.content.slice(0, 700)}`)
    .join('\n\n');

  return [
    `[AntigravityHost Cross-Harness Handoff]`,
    `From: ${srcMeta.label}  ->  To: ${dstMeta.label}`,
    `Workspace: ${sourceSession.workspace}`,
    `Original Session: ${sourceSession.title}`,
    '',
    'Recent Context:',
    transcript || '(No prior messages)',
    '',
    userNote
      ? `Handoff Instruction:\n${userNote}`
      : 'Handoff Instruction:\nContinue from the context above, verify current workspace files, and complete the next logical step cleanly.',
  ].join('\n');
}
