import { esc } from './ui.js';
import { tr } from './i18n.js';

function blocks(text) {
  const result = [];
  let fence;
  let lines = [];
  function flush() {
    if (lines.length || fence) result.push({ type: fence ? 'code' : 'text', lang: fence?.lang, raw: lines.join('\n') });
    lines = [];
  }
  for (const line of String(text || '').replace(/\r\n/g, '\n').split('\n')) {
    const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!fence && match) {
      flush();
      fence = { mark: match[1], lang: match[2].trim() };
    } else if (fence && match && match[1].startsWith(fence.mark) && !match[2].trim()) {
      flush();
      fence = null;
    } else lines.push(line);
  }
  flush();
  return result;
}

const inline = text => esc(text).replace(/`([^`\n]+)`|\*\*([^*\n]+)\*\*/g,
  (_, code, bold) => code ? '<code>' + code + '</code>' : '<strong>' + bold + '</strong>');

export function renderMarkdown(text) {
  return blocks(text).map(block => {
    if (block.type === 'code') return `<pre><code>${esc(block.raw)}</code></pre>`;
    const html = [];
    let list = '';
    for (const line of block.raw.split('\n')) {
      const item = line.match(/^\s*(?:(\d+)[.)]|[-*])\s+(.+)/);
      const nextList = item ? (item[1] ? 'ol' : 'ul') : '';
      if (list && list !== nextList) html.push(`</${list}>`);
      if (nextList && nextList !== list) html.push(`<${nextList}>`);
      list = nextList;
      if (item) { html.push(`<li>${inline(item[2])}</li>`); continue; }
      const heading = line.match(/^#{1,6}\s+(.+)/);
      if (heading) html.push(`<h3>${inline(heading[1])}</h3>`);
      else if (line.startsWith('> ')) html.push(`<blockquote>${inline(line.slice(2))}</blockquote>`);
      else if (line.trim()) html.push(`<p>${inline(line)}</p>`);
    }
    if (list) html.push(`</${list}>`);
    return html.join('');
  }).join('');
}

export function extractArtifacts(messages) {
  const artifacts = [];
  for (const m of messages || []) {
    if (m.role !== 'assistant' || m.delegationResults) continue;
    let section = null;
    function finishSection() {
      if (section?.body.some(line => line.trim())) {
        artifacts.push({ type: section.type, title: section.title, text: section.body.join('\n').trim(), messageId: m.id });
      }
      section = null;
    }
    for (const block of blocks(m.content)) {
      if (block.type === 'code') {
        finishSection();
        if (block.raw.trim()) {
          const plan = /^(plan|markdown|md)$/i.test(block.lang);
          const title = plan ? tr('Plan') : tr('{lang} snippet', { lang: block.lang || tr('Plain text') });
          artifacts.push({ type: plan ? 'plan' : 'code', title, text: block.raw, messageId: m.id });
        }
        continue;
      }
      for (const line of block.raw.split('\n')) {
        const heading = line.match(/^#{1,6}\s+(.+)$/) || line.match(/^\*\*(.+?)[:：]?\*\*[:：]?\s*$/) ||
          line.match(/^(.*(?:plan|summary|计划|方案|摘要))[:：]\s*$/i);
        if (heading) {
          finishSection();
          const title = heading[1].replace(/[:：]$/, '');
          const type = /\bplan\b|计划|方案/i.test(title) ? 'plan' : /\b(?:summary|walkthrough|artifact)\b|摘要|总结|产物/i.test(title) ? 'summary' : '';
          if (type) section = { type, title, body: [] };
        } else section?.body.push(line);
      }
    }
    finishSection();
  }
  return artifacts;
}

function highlight(line) {
  const token = /(\/\/.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(?:const|let|function|return|export|import|from|async|await|class|true|false|null|def|if|else|new|var|int|fn|pub)\b|\b\d+(?:\.\d+)?\b)/g;
  let html = '', end = 0;
  for (const m of line.matchAll(token)) {
    const type = m[0].startsWith('//') ? 'comment' : /^['"]/.test(m[0]) ? 'string' : /^\d/.test(m[0]) ? 'number' : 'keyword';
    html += esc(line.slice(end, m.index)) + `<span class="tok-${type}">${esc(m[0])}</span>`;
    end = m.index + m[0].length;
  }
  return html + esc(line.slice(end));
}

export function colorDiff(lines, preview = false) {
  return lines.map(line => {
    const type = preview ? '' : /^(diff |index |--- |\+\+\+ |new file |deleted file |[a-z]+ mode )/.test(line) ? 'meta'
      : line.startsWith('@@') ? 'hunk' : line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : '';
    return `<span class="diff-line ${type}">${type === 'meta' || type === 'hunk' ? esc(line) : highlight(line) || ' '}</span>`;
  }).join('');
}
