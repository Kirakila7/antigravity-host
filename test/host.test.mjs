import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import { arenaTargets, parseDelegation, buildHandoffPrompt } from '../src/delegation.js';
import { buildCliCommand, harnessEvents, parseStreamJsonLine } from '../src/adapters.js';
import { createSkydive, normalizeAction, parseSkydiveCommand, requiresApproval } from '../src/skydive.js';
import { createPersistentEngine } from '../src/persistent.js';
import { parseAgyPlugins } from '../src/discovery.js';
import { generateQrMatrix, generateQrSvg } from '../src/qr.js';
import { activity, turnStats } from '../public/telemetry.js';
import { createExecManager } from '../src/exec.js';
import { detectLanguage, en, zh, setLanguage, tr } from '../public/i18n.js';
import { readExecStream } from '../public/terminal.js';
import { readSnippet } from '../public/snippets.js';
import { HostStore } from '../src/store.js';
import { createHostServer } from '../src/server.js';
import { extractArtifacts, colorDiff, renderMarkdown } from '../public/markdown.js';

test('parseDelegation supports single, multi-target parallel, aliases, and plain prompts', () => {
  const plain = parseDelegation('Explain src/server.js architecture');
  assert.equal(plain.isDelegation, false);
  assert.deepEqual(plain.targets, []);

  const single = parseDelegation('#cc review auth middleware');
  assert.equal(single.isDelegation, true);
  assert.deepEqual(single.targets, ['claude']);
  assert.equal(single.cleanPrompt, 'review auth middleware');

  const multi = parseDelegation('#claude #codex #antigravity audit security in parallel');
  assert.equal(multi.isDelegation, true);
  assert.deepEqual(multi.targets, ['claude', 'codex', 'agy']);
  assert.equal(multi.cleanPrompt, 'audit security in parallel');

  const unknownHash = parseDelegation('#todo remember to update changelog');
  assert.equal(unknownHash.isDelegation, false);
});

test('buildHandoffPrompt packages workspace, source/target labels, recent context, and note', () => {
  const prompt = buildHandoffPrompt(
    {
      harness: 'agy',
      workspace: '/tmp/my-project',
      title: 'Fix SSE reconnect',
      messages: [
        { role: 'user', harness: 'agy', content: 'Check SSE disconnect handling' },
        { role: 'assistant', harness: 'agy', content: 'Found missing retry timer in app.js' },
      ],
    },
    'claude',
    'Write a unit test covering reconnect backoff.',
  );
  assert.match(prompt, /From: Antigravity\s+->\s+To: Claude Code/);
  assert.match(prompt, /Workspace: \/tmp\/my-project/);
  assert.match(prompt, /Found missing retry timer in app\.js/);
  assert.match(prompt, /Write a unit test covering reconnect backoff\./);
});

test('parseStreamJsonLine handles thoughts, tools, claude blocks, deltas, final results, and conversation_id', () => {
  const t = parseStreamJsonLine('{"type":"thought","text":"Planning step 1","conversation_id":"conv-123"}');
  assert.deepEqual(t, { type: 'thought', text: 'Planning step 1', conversationId: 'conv-123' });

  const tool = parseStreamJsonLine('{"type":"tool_use","tool_name":"read_file","status":"running","summary":"src/server.js"}');
  assert.equal(tool.type, 'tool');
  assert.equal(tool.tool.name, 'read_file');

  const claude = parseStreamJsonLine('{"type":"assistant","session_id":"s-9","message":{"content":[{"type":"text","text":"Hello from Claude"}]}}');
  assert.deepEqual(claude, { type: 'delta', text: 'Hello from Claude', conversationId: 's-9' });

  const finalRes = parseStreamJsonLine('{"type":"result","result":"All done!","conversation_id":"conv-123"}');
  assert.deepEqual(finalRes, { type: 'final', text: 'All done!', conversationId: 'conv-123' });

  assert.equal(parseStreamJsonLine('plain log line'), null);
});

test('parseAgyPlugins parses real agy plugin list output format', () => {
  const sample = [
    'Installed plugins:',
    '  - chrome-devtools-plugin (enabled, 1.2.0)',
    '    Components: mcp, skills (4)',
    '  - volcengine-core (enabled, 0.9.1)',
    '    Components: skills (6), rules (1)',
  ].join('\n');
  const plugins = parseAgyPlugins(sample);
  assert.equal(plugins.length, 2);
  assert.equal(plugins[0].name, 'chrome-devtools-plugin');
  assert.equal(plugins[0].status, 'enabled');
  assert.equal(plugins[0].version, '1.2.0');
  assert.equal(plugins[0].components, 'mcp, skills (4)');
  assert.equal(plugins[1].name, 'volcengine-core');
});

test('generateQrMatrix & generateQrSvg produce ISO-18004 compliant finder patterns, dark module, and SVG', () => {
  const url = 'http://192.168.1.42:4173/?token=AbCdEf1234567890_xyz';
  const mat = generateQrMatrix(url);
  const n = mat.length;
  assert.ok(n >= 21 && (n - 17) % 4 === 0, `Unexpected QR size ${n}`);
  // Top-left finder corners & center
  assert.equal(mat[0][0], true);
  assert.equal(mat[0][6], true);
  assert.equal(mat[6][0], true);
  assert.equal(mat[3][3], true);
  assert.equal(mat[1][1], false);
  // Top-right & bottom-left finder centers
  assert.equal(mat[3][n - 4], true);
  assert.equal(mat[n - 4][3], true);
  // Fixed dark module at (size - 8, 8)
  assert.equal(mat[n - 8][8], true);

  const svg = generateQrSvg(url);
  assert.ok(svg.startsWith('<svg '));
  assert.ok(svg.includes('<path d="M'));
  assert.ok(svg.endsWith('</svg>'));
});

test('HostStore performs atomic persistence and recovers from backup on corrupted state.json', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-host-store-'));
  try {
    const store1 = new HostStore(tmp);
    const s = store1.createSession({ title: 'First Session', harness: 'agy', workspace: tmp });
    store1.appendMessage(s.id, { role: 'user', content: 'Hello' });
    // Second write populates state.backup.json
    store1.appendMessage(s.id, { role: 'assistant', content: 'World' });
    assert.ok(fs.existsSync(path.join(tmp, 'state.backup.json')));

    // Corrupt primary state.json
    fs.writeFileSync(path.join(tmp, 'state.json'), '{broken-json', 'utf8');
    const store2 = new HostStore(tmp);
    assert.equal(store2.listSessions().length, 1);
    assert.equal(store2.listSessions()[0].title, 'First Session');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('End-to-end Host server: bootstrap, demo streaming, # parallel delegation, handoff, and D-one MCP roundtrip', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-host-e2e-'));

  // Spin up a mock local D-one Agent MCP Server to verify full claim -> execute -> complete roundtrip!
  const mcpCalls = [];
  const mockDoneServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const name = body?.params?.name;
      const args = body?.params?.arguments || {};
      mcpCalls.push({ name, args });
      let payload = { ok: true };
      if (name === 'done_list_tasks') {
        payload = {
          tasks: [
            { id: 'task-101', text: 'Draft AntigravityHost release notes', done: false, status: 'idle', priority: 1 },
          ],
        };
      }
      const rpc = {
        jsonrpc: '2.0',
        id: body.id || 1,
        result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rpc));
    });
  });

  await new Promise(resolve => mockDoneServer.listen(0, '127.0.0.1', resolve));
  const mockDonePort = mockDoneServer.address().port;

  const host = await createHostServer({ port: 0, host: '127.0.0.1', dataDir: tmp, workspace: tmp, demo: true });
  // Point store's D-one bridge to our mock MCP server
  host.store.state.doneBridge = {
    endpoint: `http://127.0.0.1:${mockDonePort}/mcp`,
    token: 'test-token',
    autoLoadLocalConfig: false,
  };
  host.store.save();

  const base = `http://127.0.0.1:${host.port}`;

  try {
    // 1. Health & Bootstrap
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.service, 'antigravity-host');

    const boot = await (await fetch(`${base}/api/bootstrap`)).json();
    assert.equal(boot.demo, true);
    assert.ok(boot.qrSvg.startsWith('<svg '));
    assert.ok(boot.harnesses.agy);

    // 2. Create parent session & trigger #claude #codex parallel delegation
    const created = await (
      await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Main AGY Thread', harness: 'agy', workspace: tmp }),
      })
    ).json();
    const parentId = created.session.id;

    const delegated = await (
      await fetch(`${base}/api/sessions/${parentId}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: '#claude #codex review API routes in parallel' }),
      })
    ).json();
    assert.equal(delegated.delegated, true);
    assert.equal(delegated.children.length, 2);
    assert.deepEqual(
      delegated.children.map(c => c.harness).sort(),
      ['claude', 'codex'],
    );

    // 3. Cross-Harness Handoff
    const handoff = await (
      await fetch(`${base}/api/sessions/${parentId}/handoff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetHarness: 'grok', note: 'Verify protocol spec' }),
      })
    ).json();
    assert.equal(handoff.session.harness, 'grok');
    assert.equal(handoff.session.handoffFrom, parentId);

    // 4. D-one Agent MCP Bridge: list tasks -> dispatch -> auto-complete back to D-one!
    const doneTasks = await (await fetch(`${base}/api/done/tasks`)).json();
    assert.equal(doneTasks.ok, true);
    assert.equal(doneTasks.data.tasks[0].id, 'task-101');

    const doneRun = await (
      await fetch(`${base}/api/done/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: 'task-101', text: 'Draft AntigravityHost release notes', harness: 'agy' }),
      })
    ).json();
    assert.equal(doneRun.session.doneTaskId, 'task-101');

    // Wait up to 4s for demo stream to complete and invoke done_complete_task
    const deadline = Date.now() + 4500;
    while (Date.now() < deadline) {
      if (mcpCalls.some(c => c.name === 'done_complete_task')) break;
      await new Promise(r => setTimeout(r, 120));
    }

    assert.ok(mcpCalls.some(c => c.name === 'done_claim_task' && c.args.task_id === 'task-101'));
    assert.ok(mcpCalls.some(c => c.name === 'done_complete_task' && c.args.task_id === 'task-101'));

    // Verify child sessions finished cleanly
    const finalBoot = await (await fetch(`${base}/api/bootstrap`)).json();
    const claudeChild = finalBoot.sessions.find(s => s.id === delegated.children[0].id);
    assert.equal(claudeChild.status, 'idle');
    assert.ok(claudeChild.messages.some(m => m.role === 'assistant' && m.content.length > 20));
  } finally {
    await host.close();
    await new Promise(resolve => mockDoneServer.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

async function fixture(t, options = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v02-'));
  const workspace = path.join(tmp, 'nebula workspace');
  const dataDir = path.join(tmp, 'host-data');
  fs.mkdirSync(workspace);
  const host = await createHostServer({ port: 0, demo: true, workspace, dataDir, ...options });
  t.after(async () => {
    await host.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  async function request(route, method = 'GET', body) {
    const res = await fetch(`http://127.0.0.1:${host.port}${route}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }
  return { tmp, workspace, dataDir, host, request };
}

async function waitFor(check) {
  const limit = Date.now() + 6000;
  while (!check()) {
    assert.ok(Date.now() < limit, 'Timed out waiting for run to settle');
    await new Promise(r => setTimeout(r, 30));
  }
}

test('PATCH /api/sessions/:id validates an entire patch and persists options, pin and read state', async t => {
  const { host, request, dataDir } = await fixture(t);
  const { id } = (await request('/api/sessions', 'POST', {})).body.session;
  const route = '/api/sessions/' + id;
  const patch = { pinned: true, unread: true, title: 'Plan review', effort: 'max', mode: 'accept-edits', sandbox: false };
  const res = await request(route, 'PATCH', patch);
  assert.equal(res.status, 200);
  for (const [key, value] of Object.entries(patch)) assert.equal(res.body.session[key], value);
  for (const bad of [{ pinned: 1 }, { unread: 'false' }, { title: ' ' }, { title: 'unexpected', id: 'oops' }, { effort: 'invalid' }, { mode: false }, { sandbox: 0 }, {}]) {
    assert.equal((await request(route, 'PATCH', bad)).status, 400);
  }
  assert.equal((await request('/api/sessions/no-such-id', 'PATCH', { unread: false })).status, 404);
  const beforeRead = host.store.getSession(id).updatedAt;
  assert.equal((await request(route, 'PATCH', { unread: false })).status, 200);
  const saved = new HostStore(dataDir).getSession(id);
  assert.equal(saved.unread, false);
  assert.equal(saved.updatedAt, beforeRead);
  assert.equal(saved.title, patch.title);
  assert.equal(saved.pinned, true);
  assert.equal(saved.sandbox, false);
});

test('v0.1 store loads old threads and recovers an interrupted run without inventing timings', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v01-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tmp, 'state.json'), JSON.stringify({ version: 1, sessions: [{
    id: 'existing', title: 'Work in progress', workspace: tmp, status: 'running', harness: 'agy', messages: [{
      id: 'a', role: 'assistant', content: 'Earlier output.', status: 'running', tools: [{ name: 'read_file', status: 'running' }],
    }],
  }] }));
  const h = await createHostServer({ port: 0, demo: true, workspace: tmp, dataDir: tmp });
  t.after(() => h.close());
  const s = h.store.getSession('existing');
  assert.equal(s.pinned, false);
  assert.equal(s.unread, true);
  assert.equal(s.status, 'error');
  assert.equal(s.messages[0].durationMs, null);
  assert.equal(s.messages[0].tools[0].status, 'stopped');
  assert.match(s.messages[0].content, /^Earlier output/);
});

test('parallel children backflow into their originating parent turn, with durations, snippets and persisted jump targets', async t => {
  const { request, host, dataDir } = await fixture(t);
  const parent = (await request('/api/sessions', 'POST', { title: 'Parent' })).body.session;
  const send = prompt => request('/api/sessions/' + parent.id + '/prompt', 'POST', { prompt });
  const first = (await send('#claude #codex first review')).body.children;
  const second = (await send('#claude second review')).body.children;
  const all = [...first, ...second];
  const notices = () => host.store.getSession(parent.id).messages.filter(m => m.delegationResults);
  assert.deepEqual(notices().map(m => m.delegationResults.length), [2, 1]);
  await waitFor(() => all.every(s => host.store.getSession(s.id).status === 'idle'));
  for (const [index, children] of [first, second].entries()) {
    const cards = notices()[index].delegationResults;
    assert.deepEqual(cards.map(r => r.childId), children.map(c => c.id));
    for (const card of cards) {
      const child = host.store.getSession(card.childId);
      const assistant = child.messages.find(m => m.id === card.messageId);
      assert.equal(child.harness, card.harness);
      assert.equal(card.status, 'done');
      assert.equal(child.unread, true);
      assert.ok(card.durationMs > 0 && card.durationMs === assistant.durationMs);
      assert.ok(assistant.thoughtDurationMs > 0 && assistant.thoughtDurationMs < assistant.durationMs);
      assert.match(card.snippet, index === 0 ? /first review/ : /second review/);
      assert.deepEqual(assistant.tools.map(t => t.name), ['read_file', 'edit_file', 'run_tests']);
      assert.ok(assistant.tools.every(t => t.status === 'done' && t.durationMs > 0));
      assert.deepEqual(extractArtifacts(child.messages).map(a => a.type), ['plan', 'summary', 'code']);
    }
  }
  const saved = new HostStore(dataDir).getSession(parent.id);
  assert.equal(saved.unread, true);
  assert.deepEqual(saved.messages.filter(m => m.delegationResults), notices());
});

test('stopped and replaced runs settle once without corrupting the next run or leaving running cards', async t => {
  const { host, request } = await fixture(t);
  const parent = host.store.createSession();
  const [child] = (await request('/api/sessions/' + parent.id + '/prompt', 'POST', { prompt: '#claude first pass' })).body.children;
  const route = '/api/sessions/' + child.id;
  await request(route + '/stop', 'POST');
  const cards = parent.messages.at(-1).delegationResults;
  assert.equal(cards[0].status, 'stopped');
  await request(route + '/prompt', 'POST', { prompt: 'Second pass' });
  await request(route + '/prompt', 'POST', { prompt: 'Final pass' });
  await waitFor(() => host.store.getSession(child.id).status === 'idle');
  assert.deepEqual(host.store.getSession(child.id).messages.filter(m => m.role === 'assistant').map(m => m.status), ['stopped', 'stopped', 'done']);
  assert.equal(cards.length, 1);
  assert.match(cards[0].snippet, /Final pass/);
});

test('GET /api/git/diff returns real staged and working diffs, deleted files and bounded UTF-8 previews', async t => {
  const { workspace, request } = await fixture(t);
  const git = (...args) => execFileSync('git', ['-c', 'commit.gpgSign=false', '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args], { cwd: workspace });
  git('init', '-q');
  const file = 'source 文件.js';
  fs.writeFileSync(path.join(workspace, file), 'const value = 1;\n');
  fs.writeFileSync(path.join(workspace, 'gone'), 'to delete\n');
  git('add', '.');
  git('commit', '-qm', 'baseline');
  fs.writeFileSync(path.join(workspace, file), 'const value = 2;\n');
  git('add', '--', file);
  fs.writeFileSync(path.join(workspace, file), 'const value = 3;\n');
  git('rm', '-q', 'gone');
  const utf8 = '猫'.repeat(35_000);
  fs.writeFileSync(path.join(workspace, 'new.md'), utf8);
  fs.writeFileSync(path.join(workspace, 'blob'), Buffer.from([0, 1, 2]));
  const diff = file => request('/api/git/diff?' + new URLSearchParams({ workspace, file }));
  const changed = (await request('/api/git?' + new URLSearchParams({ workspace }))).body;
  assert.ok(changed.files.some(f => f.path === file && f.status === 'MM'));
  assert.ok(changed.files.some(f => f.path === 'new.md' && f.status === '??'));
  const tracked = await diff(file);
  assert.equal(tracked.status, 200);
  assert.equal(tracked.body.kind, 'diff');
  assert.ok(tracked.body.staged && tracked.body.unstaged);
  assert.match(tracked.body.diff, /@@.*@@/);
  assert.match(tracked.body.diff, /-const value = 1;/);
  assert.match(tracked.body.diff, /\+const value = 3;/);
  assert.match((await diff('gone')).body.diff, /-to delete/);
  const preview = (await diff('new.md')).body;
  assert.equal(preview.kind, 'preview');
  assert.equal(preview.truncated, true);
  assert.ok(preview.preview.length > 1000 && Buffer.byteLength(preview.preview) <= 65536);
  assert.ok(utf8.startsWith(preview.preview));
  assert.equal((await diff('blob')).body.kind, 'binary');
});

test('GET /api/git/diff rejects traversal, unregistered roots, directory and symlink escapes with HTTP 400', async t => {
  const { tmp, workspace, request } = await fixture(t);
  execFileSync('git', ['init', '-q'], { cwd: workspace });
  const other = path.join(tmp, 'sibling');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'outside.txt'), 'private fixture');
  fs.symlinkSync(other, path.join(workspace, 'linked-dir'), 'dir');
  fs.symlinkSync(path.join(other, 'outside.txt'), path.join(workspace, 'linked-file'));
  for (const [ws, file] of [
    [workspace, '../sibling/outside.txt'], [workspace, 'sub/../inside'], [workspace, '..\\sibling\\outside.txt'],
    [workspace, path.join(other, 'outside.txt')], [workspace, 'linked-file'], [workspace, 'linked-dir/outside.txt'],
    [workspace, '.git/config'], [workspace, './'], [other, 'outside.txt'], [workspace + '/../sibling', 'outside.txt'],
  ]) {
    const res = await request('/api/git/diff?' + new URLSearchParams({ workspace: ws, file }));
    assert.equal(res.status, 400, file);
    assert.ok(!JSON.stringify(res.body).includes('private fixture'));
  }
});

test('GET /api/search finds case-insensitive workspaces, session titles and exact message jump targets', async t => {
  const { host, workspace, request } = await fixture(t);
  const s = host.store.createSession({ title: 'Nebula launch' });
  const msg = host.store.appendMessage(s.id, { role: 'user', content: 'Use the NEBULA worker.' });
  const found = await request('/api/search?q=nebULa');
  assert.equal(found.status, 200);
  assert.deepEqual(found.body.workspaces, [workspace]);
  assert.deepEqual(found.body.sessions.map(r => r.id), [s.id]);
  assert.deepEqual(found.body.messages, [{ sessionId: s.id, messageId: msg.id, title: s.title, snippet: msg.content }]);
  for (const q of ['', 'unmatched']) {
    assert.deepEqual((await request('/api/search?q=' + q)).body, { sessions: [], messages: [], workspaces: [] });
  }
});

test('AGY step_update and result records preserve timestamps, call identity, failure and final text', () => {
  const event = {
    event: 'step_update', step_update: { step_index: 4, conversation_id: 'live', state: 'DONE', step_type: 'tool',
      tool_name: 'run_command', duration_seconds: .25, tool_info: { parameters: { CommandLine: 'npm test' } } },
  };
  assert.deepEqual(parseStreamJsonLine(JSON.stringify(event)), {
    type: 'tool', conversationId: 'live', tool: { id: '4', name: 'run_command', status: 'done', summary: 'npm test', durationMs: 250 },
  });
  event.step_update.tool_info.error = { message: 'command failed' };
  assert.equal(parseStreamJsonLine(JSON.stringify(event)).tool.status, 'error');
  assert.deepEqual(parseStreamJsonLine('{"event":"result","result":{"conversation_id":"live","status":"SUCCESS","response":"OK"}}'),
    { type: 'final', conversationId: 'live', text: 'OK', error: '' });
});

test('artifact extraction and coloring treat fenced markdown, draft code and filenames as text', () => {
  const content = ['## Plan', '1. Read the file.', '```js', '// ## Plan', '<script>demo</script>', '```'].join('\n');
  const artifacts = extractArtifacts([{ id: 'u', role: 'user', content }, { id: 'a', role: 'assistant', content }]);
  assert.deepEqual(artifacts.map(a => [a.type, a.messageId]), [['plan', 'a'], ['code', 'a']]);
  assert.equal(artifacts[1].text, '// ## Plan\n<script>demo</script>');
  assert.ok(renderMarkdown(content).includes('&lt;script&gt;'));
  const html = colorDiff(['@@ -1 +1 @@', '-const x = 0;', '+const x = "<img>";']);
  for (const cls of ['hunk', 'removed', 'added', 'tok-keyword']) assert.ok(html.includes(cls));
  assert.ok(html.includes('&lt;img&gt;'));
});

async function listenEvents(host) {
  const controller = new AbortController();
  const res = await fetch(`http://127.0.0.1:${host.port}/api/events`, { signal: controller.signal });
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  async function next() {
    while (!buffer.includes('\n\n')) {
      const part = await reader.read();
      if (part.done) throw new Error('SSE ended unexpectedly');
      buffer += part.value;
    }
    const at = buffer.indexOf('\n\n');
    const [event, data] = buffer.slice(0, at).split('\n');
    buffer = buffer.slice(at + 2);
    return { event: event.slice(7), data: JSON.parse(data.slice(6)) };
  }
  return { next, close: () => controller.abort() };
}

test('SSE notifies an open parent when a child settles and supplies the latest cards on reconnect', async t => {
  const { host, request } = await fixture(t);
  const parent = host.store.createSession();
  const events = await listenEvents(host);
  try {
    assert.equal((await events.next()).event, 'ready');
    assert.equal((await events.next()).data.sessions[0].id, parent.id);
    const [child] = (await request('/api/sessions/' + parent.id + '/prompt', 'POST', { prompt: '#demo review session state' })).body.children;
    const timeout = setTimeout(events.close, 6000);
    try {
      let found;
      while (!found) {
        const packet = await events.next();
        if (packet.event === 'session_updated' && packet.data.session.id === parent.id) {
          found = packet.data.session.messages.at(-1)?.delegationResults?.find(r => r.status === 'done');
        }
      }
      assert.equal(found.childId, child.id);
    } finally { clearTimeout(timeout); }
  } finally { events.close(); }
  const reconnected = await listenEvents(host);
  try {
    await reconnected.next();
    const { event, data } = await reconnected.next();
    assert.equal(event, 'snapshot');
    assert.equal(data.sessions.find(s => s.id === parent.id).messages.at(-1).delegationResults[0].status, 'done');
  } finally { reconnected.close(); }
});

test('failed CLI launch settles the delegated card with an error and usable thread link', async t => {
  const { host, tmp, request } = await fixture(t, { demo: false });
  // A removed workspace fails before a real CLI can execute, installed or otherwise.
  const parent = host.store.createSession({ workspace: path.join(tmp, 'removed-project') });
  const [child] = (await request('/api/sessions/' + parent.id + '/prompt', 'POST', { prompt: '#claude inspect the old workspace' })).body.children;
  await waitFor(() => host.store.getSession(child.id).status === 'error');
  const card = parent.messages.at(-1).delegationResults[0];
  assert.equal(card.childId, child.id);
  assert.equal(card.status, 'error');
  assert.ok(card.snippet.length && card.durationMs >= 0);
  assert.equal(parent.unread, true);
});

function repoGit(cwd, ...args) {
  return execFileSync('git', ['-c', 'commit.gpgSign=false', '-c', 'user.name=Fixture',
    '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8' }).trimEnd();
}

function initRepo(workspace) {
  repoGit(workspace, 'init', '-qb', 'main');
  fs.writeFileSync(path.join(workspace, 'source.txt'), 'baseline\n');
  repoGit(workspace, 'add', 'source.txt');
  repoGit(workspace, 'commit', '-qm', 'baseline');
}

test('#arena resolves up to three installed harnesses, respects leading directives and preserves multiline prompts', () => {
  const task = 'Compare these two options:\n\n    one\n    two';
  assert.deepEqual(parseDelegation('#ARENA  ' + task), { targets: [], cleanPrompt: task, isDelegation: true, arena: true });
  assert.deepEqual(parseDelegation('#cc #arena #claude solve').targets, ['claude']);
  assert.equal(parseDelegation('#arena').cleanPrompt, '');
  for (const text of ['explain #arena', '#arena-tools x', '#arenas foo', '#arena.md']) {
    assert.equal(parseDelegation(text).isDelegation, false);
  }
  const available = Object.fromEntries(['muse', 'demo', 'grok', 'gemini', 'codex'].map(id => [id, { installed: true }]));
  assert.deepEqual(arenaTargets(available), ['codex', 'gemini', 'grok']);
  assert.deepEqual(arenaTargets({ demo: { installed: true } }), []);
  assert.deepEqual(arenaTargets({}, true), ['agy', 'claude', 'codex']);
});

test('live telemetry counts Unicode output and reasoning, unique tool steps and parallel wall time', () => {
  const a = { id: 'a', status: 'running', ts: 1000, content: '🐈OK', thoughts: '猫', tools: [{ id: 1 }] };
  assert.deepEqual(turnStats(a, 1500), { running: true, elapsed: 500, chars: 4, tokens: 1, tools: 1, speed: 2 });
  const b = { id: 'b', status: 'done', ts: 1100, durationMs: 400, content: 'eight!!!', tools: [{ id: 1 }, { id: 2 }] };
  a.content += '!';
  assert.deepEqual(activity({ delegationResults: [{ childId: 'c', messageId: 'a' }, { response: b }] },
    [{ id: 'c', messages: [a] }], 2000), { running: true, elapsed: 1000, tools: 3, tokens: 4, chars: 13 });
  assert.equal(turnStats({ content: 'old message' }).speed, null);
});

test('Claude and Codex structured records preserve answer, reasoning and tool identity without counting envelopes', () => {
  const events = harnessEvents('claude', JSON.stringify({ type: 'assistant', session_id: 'native-id', message: { content: [
    { type: 'thinking', thinking: 'Compare the options.' }, { type: 'text', text: 'Answer' },
    { type: 'tool_use', id: 't17', name: 'Read', input: { file_path: 'source.txt' } },
  ] } }));
  assert.deepEqual(events.map(e => e.type), ['meta', 'thought', 'delta', 'tool']);
  assert.deepEqual(events.at(-1).tool, { id: 't17', name: 'Read', summary: 'source.txt', status: 'running' });
  assert.deepEqual(harnessEvents('claude', '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t17","is_error":true}]}}')[0].tool,
    { id: 't17', status: 'error' });
  const item = { id: 'cmd7', type: 'command_execution', command: 'git status' };
  for (const [type, status] of [['item.started', 'running'], ['item.completed', 'done']]) {
    assert.deepEqual(harnessEvents('codex', JSON.stringify({ type, item }))[0].tool, {
      id: item.id, name: item.type, summary: item.command, status,
    });
  }
  assert.deepEqual(harnessEvents('codex', '{"type":"item.completed","item":{"type":"reasoning","text":"Summary"}}'),
    [{ type: 'thought', text: 'Summary' }]);
});

test('Arena executes three demo children together, promotes existing turns once and adopts the exact finished answer once', async t => {
  const { host, request, dataDir } = await fixture(t);
  const parent = host.store.createSession();
  const route = '/api/sessions/' + parent.id;
  assert.equal((await request(route + '/prompt', 'POST', { prompt: '#arena' })).status, 400);
  const { body: match } = await request(route + '/prompt', 'POST', { prompt: '#arena Review persistence' });
  assert.equal(match.arena, true);
  assert.deepEqual(match.children.map(c => c.harness), ['agy', 'claude', 'codex']);
  const notice = parent.messages.find(m => m.id === match.noticeId);
  assert.equal(notice.arena, true);
  assert.deepEqual(notice.delegationResults.map(r => r.status), ['running', 'running', 'running']);
  const card = notice.delegationResults[1];
  const adopt = (body = card) => request(route + '/arena/' + notice.id + '/adopt', 'POST', body);
  assert.equal((await adopt()).status, 409);
  assert.equal((await adopt({ ...card, messageId: 'wrong' })).status, 400);

  const second = (await request(route + '/prompt', 'POST', { prompt: '#claude Compare another task' })).body;
  const compare = () => request(route + '/arena/' + second.noticeId + '/compare', 'POST', {});
  assert.deepEqual((await compare()).body.children.map(c => c.harness), ['agy', 'codex']);
  assert.equal((await compare()).body.children.length, 0);
  assert.equal(parent.messages.filter(m => m.role === 'user').length, 2);
  assert.equal((await adopt(second.session.messages.at(-1).delegationResults[0])).status, 400);
  await waitFor(() => host.store.state.sessions.every(s => s.status !== 'running'));
  const answer = host.store.getSession(card.childId).messages.find(m => m.id === card.messageId);
  assert.ok(answer.content && answer.thoughts && answer.tools.length && answer.durationMs > 0);
  await request('/api/sessions/' + card.childId + '/prompt', 'POST', { prompt: 'Different task in this lane' });
  assert.equal(notice.delegationResults[1].messageId, answer.id);
  assert.equal((await adopt()).status, 200);
  const accepted = parent.messages.at(-1);
  assert.equal(accepted.content, answer.content);
  assert.deepEqual(accepted.tools, answer.tools);
  assert.equal(accepted.adoptedFrom.messageId, answer.id);
  assert.deepEqual(notice.winner, { childId: card.childId, messageId: answer.id });
  assert.equal((await adopt()).status, 200);
  assert.equal((await adopt(notice.delegationResults[2])).status, 409);
  assert.equal(parent.messages.filter(m => m.adoptedFrom).length, 1);
  assert.equal(new HostStore(dataDir).getSession(parent.id).messages.at(-1).content, answer.content);
});

test('worktree endpoints create real branches, list live changes from linked checkouts and safely release ownership', async t => {
  const { workspace, dataDir, request } = await fixture(t);
  initRepo(workspace);
  const main = fs.realpathSync(workspace);
  const create = slug => request('/api/worktrees', 'POST', { workspace, slug });
  const list = ws => request('/api/worktrees?' + new URLSearchParams({ workspace: ws }));
  const cleanup = target => request('/api/worktrees/cleanup', 'POST', { path: target });
  const made = await create('lane-1');
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const tree = made.body.worktree;
  assert.equal(tree.branch, 'agy-host/lane-1');
  assert.ok(tree.path.startsWith(path.join(fs.realpathSync(dataDir), 'worktrees') + path.sep));
  assert.equal(repoGit(tree.path, 'branch', '--show-current'), tree.branch);
  assert.equal(repoGit(main, 'rev-parse', 'HEAD'), repoGit(tree.path, 'rev-parse', 'HEAD'));
  assert.equal((await create('lane-1')).status, 400);
  for (const slug of ['../no', 'contains/slash', '-dash', '..']) assert.equal((await create(slug)).status, 400);
  fs.writeFileSync(path.join(tree.path, 'source.txt'), 'only in lane one\n');
  fs.writeFileSync(path.join(tree.path, 'untracked'), 'work in progress');
  const trees = (await list(tree.path)).body.worktrees;
  assert.equal(trees.length, 2);
  assert.deepEqual(trees.find(w => w.current), { path: tree.path, branch: tree.branch, managed: true, current: true, changedFileCount: 2 });
  assert.equal(trees.find(w => w.path === main).changedFileCount, 0);
  const diff = await request('/api/git/diff?' + new URLSearchParams({ workspace, worktree: tree.path, file: 'source.txt' }));
  assert.equal(diff.status, 200);
  assert.match(diff.body.diff, /\+only in lane one/);
  assert.equal((await cleanup(tree.path)).status, 400);
  assert.equal((await cleanup(main)).status, 400);
  assert.equal(fs.readFileSync(path.join(main, 'source.txt'), 'utf8'), 'baseline\n');
  // Even a real linked worktree at a plausible host path belongs to its creator.
  const unowned = path.join(path.dirname(tree.path), 'user-owned');
  repoGit(main, 'worktree', 'add', '-q', '--detach', unowned);
  assert.equal((await cleanup(unowned)).status, 400);
  assert.ok(fs.existsSync(path.join(unowned, '.git')));
  const recycled = (await create('recycled')).body.worktree;
  repoGit(main, 'worktree', 'remove', recycled.path);
  repoGit(main, 'worktree', 'add', '-q', '--detach', recycled.path);
  assert.equal((await list(workspace)).body.worktrees.find(w => w.path === recycled.path).managed, false);
  assert.equal((await cleanup(recycled.path)).status, 400);
  assert.ok(fs.existsSync(path.join(recycled.path, '.git')));
  const alias = path.join(path.dirname(tree.path), 'alias');
  fs.symlinkSync(main, alias, 'dir');
  assert.equal((await cleanup(alias)).status, 400);
  assert.equal((await cleanup(path.dirname(tree.path))).status, 400);
  repoGit(tree.path, 'add', '.');
  repoGit(tree.path, 'commit', '-qm', 'retain this change');
  const savedCommit = repoGit(tree.path, 'rev-parse', 'HEAD');
  assert.equal((await cleanup(tree.path)).status, 200);
  assert.equal(fs.existsSync(tree.path), false);
  assert.equal(repoGit(main, 'rev-parse', tree.branch), savedCommit);
  assert.equal((await list(workspace)).body.worktrees.some(w => w.path === tree.path), false);
  assert.equal((await cleanup(tree.path)).status, 400);
});

test('invalid, bare and unborn repositories cannot silently run an unisolated request', async t => {
  const { workspace, tmp, host, request } = await fixture(t);
  const parent = host.store.createSession();
  for (const prepare of [() => {}, () => repoGit(workspace, 'init', '-q')]) {
    prepare();
    assert.equal((await request('/api/worktrees', 'POST', { workspace })).status, 400);
    assert.equal((await request('/api/sessions', 'POST', { workspace, isolatedWorktree: true })).status, 400);
    const failed = await request('/api/sessions/' + parent.id + '/prompt', 'POST', { prompt: '#arena draft a plan', isolatedWorktree: true });
    assert.equal(failed.status, 400);
    assert.equal(parent.messages.length, 0);
    assert.equal(host.store.state.sessions.length, 1);
  }
  const bare = path.join(tmp, 'bare.git');
  repoGit(tmp, 'init', '--bare', '-q', bare);
  assert.equal((await request('/api/worktrees', 'POST', { workspace: bare })).status, 400);
  assert.equal((await request('/api/worktrees', 'POST', { workspace: path.join(workspace, '.git') })).status, 400);
});

test('isolated sessions, explicit delegates, forks and handoffs receive distinct real checkouts; busy cleanup is refused', async t => {
  const { workspace, request, host } = await fixture(t);
  initRepo(workspace);
  const { body: made } = await request('/api/sessions', 'POST', { workspace, isolatedWorktree: true });
  const parent = made.session;
  assert.equal(parent.workspace, parent.worktree.path);
  const route = '/api/sessions/' + parent.id;
  const { children } = (await request(route + '/prompt', 'POST', { prompt: '#claude #codex Inspect this file' })).body;
  const cleanup = target => request('/api/worktrees/cleanup', 'POST', { path: target });
  assert.equal((await cleanup(children[0].workspace)).status, 409);
  const fork = (await request(route + '/fork', 'POST', {})).body.session;
  const handoff = (await request(route + '/handoff', 'POST', { targetHarness: 'codex' })).body.session;
  const sessions = [parent, ...children, fork, handoff];
  assert.equal(new Set(sessions.map(s => s.workspace)).size, sessions.length);
  for (const s of sessions) {
    assert.equal(s.projectWorkspace, workspace);
    assert.equal(repoGit(s.workspace, 'branch', '--show-current'), s.worktree.branch);
  }
  await waitFor(() => sessions.every(s => host.store.getSession(s.id).status !== 'running'));
  assert.equal((await cleanup(children[0].workspace)).status, 200);
  assert.equal((await request('/api/sessions/' + children[0].id + '/prompt', 'POST', { prompt: 'Continue' })).status, 409);
  const normal = host.store.createSession({ workspace });
  const moved = (await request('/api/sessions/' + normal.id + '/prompt', 'POST', { prompt: 'Work separately', isolatedWorktree: true })).body.session;
  assert.equal(moved.workspace, moved.worktree.path);
  assert.equal(moved.projectWorkspace, workspace);
});

test('fork snapshots are inclusive, independent, optionally switch harness, and never resume the source provider or D-one task', async t => {
  const { host, request, dataDir } = await fixture(t);
  const parent = host.store.createSession({ title: 'Original', model: 'model-a', effort: 'max', doneTaskId: 'source-only' });
  const first = host.store.appendMessage(parent.id, { role: 'user', content: 'First question' });
  const turn = host.store.appendMessage(parent.id, { content: 'First answer', thoughts: 'Reason', tools: [{ name: 'Read' }] });
  host.store.appendMessage(parent.id, { role: 'user', content: 'Later question' });
  host.store.updateSession(parent.id, { externalConversationId: 'original-native-session' });
  const fork = body => request('/api/sessions/' + parent.id + '/fork', 'POST', body);
  const res = await fork({ upToMessageId: turn.id, harness: 'codex' });
  assert.equal(res.status, 201);
  const child = res.body.session;
  assert.equal(child.parentId, parent.id);
  assert.equal(child.forkedFromMessageId, turn.id);
  assert.equal(child.harness, 'codex');
  assert.equal(child.effort, 'max');
  assert.equal(child.model, '');
  assert.equal(child.doneTaskId, '');
  assert.equal(child.externalConversationId, '');
  assert.deepEqual(child.messages, [first, turn]);
  host.store.getSession(child.id).messages[1].tools[0].name = 'changed only in fork';
  assert.equal(turn.tools[0].name, 'Read');
  assert.equal((await fork({ upToMessageId: first.id })).body.session.messages.length, 1);
  assert.deepEqual((await fork({})).body.session.messages, parent.messages);
  const total = host.store.state.sessions.length;
  assert.equal((await fork({ upToMessageId: 'missing' })).status, 400);
  assert.equal((await fork({ harness: 'missing' })).status, 400);
  assert.equal(host.store.state.sessions.length, total);
  assert.equal(new HostStore(dataDir).getSession(child.id).parentId, parent.id);
});

test('Markdown and JSON downloads include full delegated reasoning, tools and adopted answers without host settings', async t => {
  const { host, request } = await fixture(t);
  const parent = host.store.createSession({ title: 'A / review "猫"' });
  const user = host.store.appendMessage(parent.id, { role: 'user', content: '#arena Explain the change' });
  const notice = host.store.appendMessage(parent.id, { content: 'Parallel delegation', arena: true, delegationResults: [] });
  const child = host.store.createSession({ harness: 'codex', parentId: parent.id, delegationMessageId: notice.id });
  const answer = host.store.appendMessage(child.id, {
    content: 'Implementation\n\n```js\nconst x = 1;\n```', thoughts: 'Check the inputs.', durationMs: 245,
    tools: [{ id: 'tool1', name: 'read_file', status: 'done', durationMs: 48, summary: 'test/host.test.mjs' }],
  });
  host.store.updateDelegationResult(child, answer);
  const route = '/api/sessions/' + parent.id;
  const adoption = await request(route + '/arena/' + notice.id + '/adopt', 'POST', { childId: child.id, messageId: answer.id });
  assert.equal(adoption.status, 200);
  const fork = (await request(route + '/fork', 'POST', { upToMessageId: notice.id })).body.session;
  assert.equal(fork.messages.at(-1).winner, undefined);
  await request('/api/sessions/' + child.id, 'DELETE');
  const base = 'http://127.0.0.1:' + host.port + route + '/export?format=';
  for (const fmt of ['md', 'json']) {
    const res = await fetch(base + fmt);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-disposition'), new RegExp('^attachment; filename="[^"/]+\\.' + fmt + '"$'));
    const text = await res.text();
    assert.ok(!text.includes(host.token));
    if (fmt === 'md') {
      assert.match(res.headers.get('content-type'), /^text\/markdown/);
      for (const part of [user.content, 'Delegation results', 'Reasoning', 'Tool steps', 'read_file', '48 ms', answer.thoughts, answer.content, 'Adopted winner']) {
        assert.ok(text.includes(part), part);
      }
    } else {
      assert.match(res.headers.get('content-type'), /^application\/json/);
      const snapshot = JSON.parse(text);
      assert.equal(snapshot.id, parent.id);
      assert.equal(snapshot.messages[1].delegationResults[0].response.content, answer.content);
      assert.deepEqual(snapshot.messages.at(-1).tools, answer.tools);
      assert.equal(snapshot.doneBridge, undefined);
    }
  }
  assert.equal((await fetch(base + 'html')).status, 400);
  assert.equal((await request('/api/sessions/missing/export?format=json')).status, 404);
  const snapshot = (await request('/api/sessions/' + fork.id + '/export?format=json')).body;
  assert.equal(snapshot.messages.at(-1).delegationResults[0].response.thoughts, answer.thoughts);
});

test('real CLI adapter processes run in separate Git worktrees and receive full adopted or truncated fork context', async t => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cli-fixtures-'));
  const originalPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + originalPath;
  t.after(() => {
    process.env.PATH = originalPath;
    fs.rmSync(bin, { recursive: true, force: true });
  });
  const script = `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const harness = path.basename(process.argv[1]), args = process.argv.slice(2);
if (args[0] === 'plugin' || args[0] === 'mcp') process.exit(0);
const prompt = harness === 'claude' ? args[args.indexOf('-p') + 1] : args.at(-1);
fs.writeFileSync('lane.json', JSON.stringify({ harness, prompt, args, cwd: process.cwd(), baseline: fs.readFileSync('source.txt', 'utf8') }));
const answer = 'Full answer from ' + harness + ' ' + 'detail '.repeat(150) + 'END-' + harness;
const emit = event => console.log(JSON.stringify(event));
if (harness === 'agy') emit({ event: 'result', result: { status: 'SUCCESS', response: answer, conversation_id: 'provider-agy' } });
if (harness === 'claude') {
  emit({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'Inspect file.' }, { type: 'tool_use', id: 'r', name: 'Read', input: { file_path: 'source.txt' } }] } });
  emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'r' }] } });
  emit({ type: 'assistant', message: { content: [{ type: 'text', text: answer }] } });
}
if (harness === 'codex') {
  emit({ type: 'item.started', item: { type: 'command_execution', id: 'c', command: 'git status' } });
  emit({ type: 'item.completed', item: { type: 'command_execution', id: 'c', command: 'git status', exit_code: 0 } });
  emit({ type: 'item.completed', item: { type: 'agent_message', id: 'a', text: answer } });
}
`;
  for (const harness of ['agy', 'claude', 'codex']) fs.writeFileSync(path.join(bin, harness), script, { mode: 0o755 });
  const { host, request, workspace } = await fixture(t, { demo: false });
  initRepo(workspace);
  fs.writeFileSync(path.join(workspace, 'source.txt'), 'local uncommitted edit\n');
  const parent = host.store.createSession({ harness: 'agy' });
  host.store.updateSession(parent.id, { externalConversationId: 'old-parent-provider-id' });
  const route = '/api/sessions/' + parent.id;
  const result = await request(route + '/prompt', 'POST', { prompt: '#arena inspect files', isolatedWorktree: true });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const { children, noticeId } = result.body;
  assert.deepEqual(children.map(c => c.harness), ['agy', 'claude', 'codex']);
  await waitFor(() => children.every(c => host.store.getSession(c.id).status !== 'running'));
  for (const child of children) {
    const trace = JSON.parse(fs.readFileSync(path.join(child.workspace, 'lane.json')));
    assert.equal(trace.harness, child.harness);
    assert.equal(trace.cwd, child.workspace);
    assert.equal(trace.baseline, 'baseline\n');
    assert.equal(trace.prompt, 'inspect files');
    assert.equal(host.store.getSession(child.id).status, 'idle');
  }
  assert.ok(!fs.existsSync(path.join(workspace, 'lane.json')));
  const winner = host.store.getSession(children[1].id);
  const answer = winner.messages.at(-1);
  assert.deepEqual(answer.tools.map(tool => [tool.name, tool.status]), [['Read', 'done']]);
  const adopted = await request(route + '/arena/' + noticeId + '/adopt', 'POST', { childId: winner.id, messageId: answer.id });
  const adoptedTurn = adopted.body.session.messages.at(-1);
  assert.equal(adoptedTurn.content, answer.content);
  await request(route + '/prompt', 'POST', { prompt: 'Parent-only follow-up' });
  await waitFor(() => parent.status !== 'running');
  const trace = JSON.parse(fs.readFileSync(path.join(workspace, 'lane.json')));
  assert.ok(trace.prompt.includes(answer.content));
  assert.ok(trace.prompt.endsWith('Parent-only follow-up'));
  assert.ok(!trace.args.includes('old-parent-provider-id'));
  assert.equal(parent.messages.at(-2).content, 'Parent-only follow-up');
  const fork = (await request(route + '/fork', 'POST', { upToMessageId: adoptedTurn.id, harness: 'codex', isolatedWorktree: true })).body.session;
  await request('/api/sessions/' + fork.id + '/prompt', 'POST', { prompt: 'Continue this fork' });
  await waitFor(() => host.store.getSession(fork.id).status !== 'running');
  const forkTrace = JSON.parse(fs.readFileSync(path.join(fork.workspace, 'lane.json')));
  assert.ok(forkTrace.prompt.includes(answer.content));
  assert.ok(forkTrace.prompt.endsWith('Continue this fork'));
  assert.ok(!forkTrace.prompt.includes('Parent-only follow-up'));
  assert.equal(fs.readFileSync(path.join(workspace, 'source.txt'), 'utf8'), 'local uncommitted edit\n');
});

test('forking a streaming turn freezes partial reasoning, tools and delegation cards without later output leaking in', async t => {
  const { host, request } = await fixture(t);
  const source = host.store.createSession();
  const turn = host.store.appendMessage(source.id, { content: 'Partial', thoughts: 'Checking', status: 'running',
    tools: [{ id: 't', name: 'read', status: 'running' }] });
  const fork = (await request('/api/sessions/' + source.id + '/fork', 'POST', { upToMessageId: turn.id })).body.session;
  assert.equal(fork.status, 'idle');
  assert.equal(fork.messages[0].status, 'stopped');
  assert.equal(fork.messages[0].tools[0].status, 'stopped');
  assert.equal(turn.tools[0].status, 'running');

  const result = (await request('/api/sessions/' + source.id + '/prompt', 'POST', { prompt: '#arena Compare snapshots' })).body;
  const captured = (await request('/api/sessions/' + source.id + '/fork', 'POST', { upToMessageId: result.noticeId })).body.session;
  const cards = captured.messages.at(-1).delegationResults;
  assert.equal(cards.length, 3);
  assert.ok(cards.every(c => c.status === 'stopped' && c.response.status === 'stopped'));
  await waitFor(() => result.children.every(c => host.store.getSession(c.id).status === 'idle'));
  const saved = (await request('/api/sessions/' + captured.id + '/export?format=json')).body;
  assert.deepEqual(saved.messages.at(-1).delegationResults, cards);
  assert.ok(source.messages.at(-1).delegationResults.every(c => c.status === 'done'));
});

test('D-one dispatch from an isolated Changes workspace keeps task execution on a separate branch', async t => {
  const { workspace, host, request } = await fixture(t);
  initRepo(workspace);
  const parent = (await request('/api/sessions', 'POST', { isolatedWorktree: true })).body.session;
  const bridge = http.createServer((req, res) => {
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', result: { content: [{ text: '{"ok":true}' }] } }));
  });
  await new Promise(resolve => bridge.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => bridge.close(resolve)));
  host.store.state.doneBridge = { endpoint: 'http://127.0.0.1:' + bridge.address().port, autoLoadLocalConfig: false };
  const result = await request('/api/done/run', 'POST', { taskId: 'isolated-task', text: 'Review the plan', workspace: parent.workspace });
  assert.equal(result.status, 201);
  const task = result.body.session;
  assert.equal(task.projectWorkspace, workspace);
  assert.notEqual(task.workspace, parent.workspace);
  assert.equal(repoGit(task.workspace, 'branch', '--show-current'), task.worktree.branch);
  await waitFor(() => host.store.getSession(task.id).doneSync === 'synced');
});

async function recordingHost(t) {
  const f = await fixture(t, { demo: false });
  const bin = path.join(f.tmp, 'bin'), log = path.join(f.tmp, 'invocations.jsonl');
  fs.mkdirSync(bin);
  const script = [
    '#!/usr/bin/env node',
    "if (['plugin', 'mcp'].includes(process.argv[2])) process.exit(0);",
    "const harness = require('node:path').basename(process.argv[1]), args = process.argv.slice(2);",
    "const prompt = harness === 'claude' ? args[args.indexOf('-p') + 1] : args.at(-1);",
    "const flag = { agy: '--mode', codex: '--sandbox', claude: '--permission-mode' }[harness];",
    "const mode = args.includes(flag) ? args[args.indexOf(flag) + 1] : 'default';",
    "require('node:fs').appendFileSync(" + JSON.stringify(log) + ", JSON.stringify({ args, mode, prompt, cwd: process.cwd() }) + '\\n');",
    "const response = prompt === 'empty' ? '  ' : mode === 'plan' ? '1. Read the source.\\n2. Verify the finished change.' : 'Execution finished.';",
    "const result = harness === 'claude' ? { type: 'result', result: response } : harness === 'codex' ?",
    "  { type: 'item.completed', item: { type: 'agent_message', text: response } } :",
    "  { event: 'result', result: { status: prompt === 'fail' ? 'ERROR' : 'SUCCESS', response, conversation_id: 'fixture-conversation' } };",
    "setTimeout(() => console.log(JSON.stringify(result)), 80);",
  ].join('\n');
  for (const cli of ['agy', 'claude', 'codex']) fs.writeFileSync(path.join(bin, cli), script, { mode: 0o755 });
  const original = process.env.PATH;
  process.env.PATH = bin + path.delimiter + original;
  t.after(() => { process.env.PATH = original; });
  return { ...f, calls: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line)) : [] };
}

async function untilEvent(stream, predicate) {
  const timeout = setTimeout(stream.close, 6000);
  try {
    for (;;) {
      const { event, data } = await stream.next();
      if (predicate(event, data)) return data;
    }
  } finally { clearTimeout(timeout); }
}

for (const mode of ['auto', 'accept-edits']) {
  test('plan approval broadcasts to two clients and executes the exact plan once in ' + mode, async t => {
    const { host, workspace, dataDir, request, calls } = await recordingHost(t);
    const s = host.store.createSession({ mode: 'plan' });
    fs.writeFileSync(path.join(workspace, 'brief.md'), 'Original acceptance criteria.');
    const route = '/api/sessions/' + s.id;
    const streams = await Promise.all([listenEvents(host), listenEvents(host)]);
    t.after(() => streams.forEach(stream => stream.close()));
    const run = await request(route + '/prompt', 'POST', { prompt: 'Outline @brief.md' });
    assert.equal(run.status, 200);
    const id = run.body.assistantMsg.id;
    // A control on the other client can change the *next* mode during streaming.
    await request(route, 'PATCH', { mode: 'auto' });
    for (const stream of streams) {
      const { session } = await untilEvent(stream, (event, data) => event === 'session_done' && data.session.id === s.id);
      assert.deepEqual(session.messages.at(-1).approval, { status: 'pending', targetMode: 'auto', planMessageId: id });
    }
    assert.equal(new HostStore(dataDir).getSession(s.id).messages.at(-1).approval.status, 'pending');
    assert.deepEqual(calls().map(c => c.mode), ['plan']);
    fs.writeFileSync(path.join(workspace, 'brief.md'), 'Different draft.');
    const approve = { messageId: id, decision: 'approve', note: 'Include a regression check.', ...(mode === 'auto' ? {} : { mode }) };
    const pair = await Promise.all([request(route + '/approve', 'POST', approve), request(route + '/approve', 'POST', approve)]);
    assert.deepEqual(pair.map(r => r.status).sort(), [200, 409]);
    for (const stream of streams) {
      const { session } = await untilEvent(stream, (event, data) => event === 'session_updated' && data.session.messages[1]?.approval?.status === 'approved');
      assert.equal(session.messages[1].approval.targetMode, mode);
      assert.equal(session.messages.at(-1).status, 'running');
    }
    await waitFor(() => s.status === 'idle');
    const [planCall, execution] = calls();
    assert.equal(calls().length, 2);
    assert.equal(execution.mode, mode);
    assert.ok(execution.args.includes('fixture-conversation'));
    assert.ok(execution.prompt.includes(s.messages[1].content));
    assert.ok(execution.prompt.includes(approve.note));
    assert.ok(planCall.prompt.includes('Original acceptance criteria.'));
    assert.ok(execution.prompt.includes('Original acceptance criteria.'));
    assert.ok(!execution.prompt.includes('Different draft.'));
    const saved = new HostStore(dataDir).getSession(s.id);
    assert.equal(saved.messages.length, 4);
    assert.equal(saved.messages[1].approval.note, approve.note);
    assert.equal(saved.messages.at(-1).approval, undefined);
    assert.equal((await request(route + '/approve', 'POST', { messageId: id, decision: 'reject' })).status, 409);
  });
}

test('approval validates the session and decision, rejects once, and restores that decision on reconnect', async t => {
  const { host, dataDir, request, calls } = await recordingHost(t);
  const s = host.store.createSession({ mode: 'plan' }), route = '/api/sessions/' + s.id;
  const run = (await request(route + '/prompt', 'POST', { prompt: 'Draft a plan.' })).body;
  const messageId = run.assistantMsg.id;
  await waitFor(() => s.status === 'idle');
  for (const fields of [{ decision: 'maybe' }, { mode: 'plan' }, { messageId: run.userMsg.id }, { messageId: 'missing' }, { note: {} }, { note: 'x'.repeat(2001) }]) {
    assert.equal((await request(route + '/approve', 'POST', { messageId, decision: 'approve', ...fields })).status, 400);
  }
  const other = host.store.createSession();
  assert.equal((await request('/api/sessions/' + other.id + '/approve', 'POST', { messageId, decision: 'approve' })).status, 400);
  assert.equal((await request('/api/sessions/missing/approve', 'POST', { messageId, decision: 'approve' })).status, 404);
  const stream = await listenEvents(host);
  t.after(stream.close);
  const reject = { messageId, decision: 'reject', note: 'Scope has changed.' };
  assert.equal((await request(route + '/approve', 'POST', reject)).status, 200);
  const update = await untilEvent(stream, (event, data) => event === 'session_updated' && data.session.id === s.id);
  assert.equal(update.session.messages.at(-1).approval.status, 'rejected');
  assert.equal((await request(route + '/approve', 'POST', reject)).status, 409);
  assert.equal((await request(route + '/prompt', 'POST', { prompt: 'Revise this plan: focus on tests', revisePlanMessageId: messageId })).status, 409);
  const reconnected = await listenEvents(host);
  t.after(reconnected.close);
  const snapshot = await untilEvent(reconnected, event => event === 'snapshot');
  assert.deepEqual(snapshot.sessions.find(session => session.id === s.id).messages, new HostStore(dataDir).getSession(s.id).messages);
  assert.equal(s.messages.length, 2);
  assert.equal(calls().length, 1);
});

test('revising targets the selected plan, busy approvals conflict, and empty, failed and stopped turns never open gates', async t => {
  const { host, workspace, request, calls } = await recordingHost(t);
  const s = host.store.createSession({ mode: 'plan' }), route = '/api/sessions/' + s.id;
  const send = (prompt, extra = {}) => request(route + '/prompt', 'POST', { prompt, ...extra });
  fs.writeFileSync(path.join(workspace, 'brief.txt'), 'Retained plan criteria.');
  const plan = (await send('First plan @brief.txt')).body.assistantMsg;
  await waitFor(() => s.status === 'idle');
  const empty = (await send('empty')).body.assistantMsg;
  const busy = await request(route + '/approve', 'POST', { messageId: plan.id, decision: 'approve' });
  assert.equal(busy.status, 409);
  await waitFor(() => s.status === 'idle');
  assert.equal(s.messages.find(m => m.id === empty.id).approval, undefined);
  await send('fail');
  await waitFor(() => s.status === 'error');
  assert.equal(s.messages.at(-1).approval, undefined);
  await send('stop');
  await request(route + '/stop', 'POST');
  assert.equal(s.messages.at(-1).status, 'stopped');
  assert.equal(s.messages.at(-1).approval, undefined);
  const revise = await send('Revise this plan: split verification into two steps.', { revisePlanMessageId: plan.id, mode: 'auto' });
  assert.equal(revise.status, 200);
  await waitFor(() => s.status === 'idle');
  assert.equal(s.messages[1].approval.reason, 'revision');
  assert.equal(s.messages.at(-1).approval.status, 'pending');
  assert.equal(calls().at(-1).mode, 'plan');
  assert.ok(calls().at(-1).prompt.includes(s.messages[1].content));
  assert.ok(calls().at(-1).prompt.includes('Retained plan criteria.'));
});

test('Files lists and searches nested text files, counts complete lines, and safely truncates multibyte previews', async t => {
  const { workspace, request } = await fixture(t);
  const write = (file, value) => {
    const target = path.join(workspace, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, value);
  };
  const code = 'a'.repeat(65535) + '猫\r\nlast\n';
  write('src/hello world.js', code);
  write('README', 'no trailing newline');
  write('empty', '');
  for (const name of ['.git/config', 'dist/output.js', 'nested/node_modules/library/a.js', '.DS_Store', 'image.png']) write(name, 'skip');
  write('blob', Buffer.concat([Buffer.alloc(65536, 65), Buffer.from([0])]));
  write('encoding.txt', Buffer.from([0xff, 0xfe]));
  write('control.txt', Buffer.from([65, 1, 66]));
  write('large.txt', ('a'.repeat(65535) + '\r\n').repeat(17));
  const files = (await request('/api/files?' + new URLSearchParams({ workspace }))).body;
  assert.deepEqual(files.files.sort(), ['README', 'empty', 'large.txt', 'src/hello world.js']);
  assert.equal(files.truncated, false);
  assert.deepEqual((await request('/api/files?q=HLWJS')).body.files, ['src/hello world.js']);
  const read = file => request('/api/file?' + new URLSearchParams({ workspace, path: file }));
  const preview = (await read('src/hello world.js')).body;
  assert.equal(preview.lineCount, 2);
  assert.equal(preview.size, Buffer.byteLength(code));
  assert.equal(preview.truncated, true);
  assert.equal(preview.content, 'a'.repeat(65535));
  assert.equal((await read('README')).body.lineCount, 1);
  assert.equal((await read('empty')).body.lineCount, 0);
  const large = (await read('large.txt')).body;
  assert.equal(large.lineCount, 17);
  assert.equal(large.content.length, 65536);
  assert.equal(large.truncated, true);
  for (const name of ['blob', 'encoding.txt', 'control.txt', 'image.png', 'dist/output.js']) assert.equal((await read(name)).status, 400, name);
});

test('Files enforces bounded breadth and depth while a filtered query can find a later match', async t => {
  const { workspace, request } = await fixture(t);
  const deep = path.join(workspace, ...Array(10).fill('nested'));
  fs.mkdirSync(deep, { recursive: true });
  fs.writeFileSync(path.join(deep, 'deep-only.txt'), 'deep');
  for (let i = 0; i < 410; i++) fs.writeFileSync(path.join(workspace, 'entry-' + i + '.txt'), String(i));
  const page = (await request('/api/files')).body;
  assert.equal(page.truncated, true);
  assert.equal(page.files.length, 400);
  assert.ok(!page.files.some(f => f.includes('deep-only')));
  assert.deepEqual((await request('/api/files?q=entry-409.txt')).body.files, ['entry-409.txt']);
  assert.deepEqual((await request('/api/files?q=deep-only')).body.files, []);
});

test('Files rejects traversal, unregistered or retargeted roots, and symlinks outside the workspace or into excluded directories', async t => {
  const { workspace, tmp, request } = await fixture(t);
  const sibling = path.join(tmp, 'nebula workspace sibling');
  fs.mkdirSync(sibling);
  fs.writeFileSync(path.join(sibling, 'outside.txt'), 'outside fixture value');
  fs.writeFileSync(path.join(workspace, 'inside.txt'), 'inside fixture value');
  fs.mkdirSync(path.join(workspace, '.git'));
  fs.writeFileSync(path.join(workspace, '.git', 'config'), 'excluded');
  fs.symlinkSync(sibling, path.join(workspace, 'link-dir'), 'dir');
  fs.symlinkSync(path.join(sibling, 'outside.txt'), path.join(workspace, 'link-file'));
  fs.symlinkSync('.git', path.join(workspace, 'git-alias'), 'dir');
  fs.symlinkSync('inside.txt', path.join(workspace, 'safe-link'));
  const read = (workspace, file) => request('/api/file?' + new URLSearchParams({ workspace, path: file }));
  for (const file of ['../nebula workspace sibling/outside.txt', 'a/../inside.txt', '..\\x', 'C:\\outside.txt',
    path.join(workspace, 'inside.txt'), '.', '', '.git/config', 'git-alias/config', 'link-file', 'link-dir/outside.txt', 'inside.txt\0']) {
    const res = await read(workspace, file);
    assert.equal(res.status, 400, file);
    assert.ok(!JSON.stringify(res.body).includes('outside fixture value'));
  }
  assert.equal((await read(workspace, 'safe-link')).body.content, 'inside fixture value');
  assert.deepEqual((await request('/api/files')).body.files.sort(), ['inside.txt', 'safe-link']);
  for (const ws of [sibling, workspace + '/../nebula workspace', '.']) {
    assert.equal((await read(ws, 'outside.txt')).status, 400);
    assert.equal((await request('/api/files?' + new URLSearchParams({ workspace: ws }))).status, 400);
  }
  const alias = path.join(tmp, 'registered-alias');
  fs.symlinkSync(workspace, alias, 'dir');
  assert.equal((await request('/api/workspaces', 'POST', { path: alias })).status, 200);
  assert.equal((await read(alias, 'inside.txt')).status, 200);
  fs.unlinkSync(alias);
  fs.symlinkSync(sibling, alias, 'dir');
  assert.equal((await read(alias, 'outside.txt')).status, 400);
});

test('Files can inspect a managed worktree without a session, and refuses unowned or recycled checkouts', async t => {
  const { workspace, request } = await fixture(t);
  initRepo(workspace);
  const tree = (await request('/api/worktrees', 'POST', { workspace, slug: 'files' })).body.worktree;
  const query = ws => '?' + new URLSearchParams({ workspace: ws, path: 'source.txt' });
  fs.writeFileSync(path.join(tree.path, 'source.txt'), 'worktree copy');
  assert.deepEqual((await request('/api/files' + query(tree.path))).body.files, ['source.txt']);
  assert.equal((await request('/api/file' + query(tree.path))).body.content, 'worktree copy');
  assert.equal((await request('/api/file' + query(workspace))).body.content, 'baseline\n');
  repoGit(tree.path, 'restore', 'source.txt');
  repoGit(workspace, 'worktree', 'remove', tree.path);
  repoGit(workspace, 'worktree', 'add', '-q', '--detach', tree.path);
  assert.equal((await request('/api/file' + query(tree.path))).status, 400);
  assert.equal((await request('/api/files' + query(tree.path))).status, 400);
});

test('typed and selected @files become bounded harness context and retain the selected bytes in forks and exports', async t => {
  const { workspace, host, request, calls } = await recordingHost(t);
  fs.mkdirSync(path.join(workspace, 'src'));
  const file = 'src/plan draft.md', excerpt = '猫'.repeat(2000) + 'END_OF_FILE';
  fs.writeFileSync(path.join(workspace, file), excerpt);
  fs.writeFileSync(path.join(workspace, 'Makefile'), 'test:\n\techo fixture\n');
  const s = host.store.createSession(), route = '/api/sessions/' + s.id;
  const prompt = 'Review @"src/plan draft.md" and @Makefile. Ask @teammate or dev@example.com.';
  const sent = await request(route + '/prompt', 'POST', { prompt, attachments: [file] });
  assert.equal(sent.status, 200);
  await waitFor(() => s.status === 'idle');
  const user = s.messages[0];
  assert.equal(user.content, prompt);
  assert.deepEqual(user.attachments.map(f => f.path), [file, 'Makefile']);
  const clipped = user.attachments[0];
  assert.ok(clipped.truncated && excerpt.startsWith(clipped.content) && Buffer.byteLength(clipped.content) <= 4096);
  const [call] = calls();
  assert.ok(call.prompt.includes(clipped.content) && call.prompt.includes('echo fixture'));
  assert.equal(call.prompt.split(clipped.content).length, 2);
  assert.ok(!call.prompt.includes('END_OF_FILE'));
  const fork = (await request(route + '/fork', 'POST', { upToMessageId: user.id })).body.session;
  assert.deepEqual(fork.messages[0].attachments, user.attachments);
  assert.deepEqual((await request(route + '/export?format=json')).body.messages[0].attachments, user.attachments);
  fs.unlinkSync(path.join(workspace, file));
  await request('/api/sessions/' + fork.id + '/prompt', 'POST', { prompt: 'Continue from the attached draft.' });
  await waitFor(() => host.store.getSession(fork.id).status === 'idle');
  assert.ok(calls().at(-1).prompt.includes(clipped.content));
});

test('invalid attachments fail before starting a run, changing its mode or creating isolated delegates', async t => {
  const { workspace, host, request, calls } = await recordingHost(t);
  initRepo(workspace);
  fs.writeFileSync(path.join(workspace, 'data.bin'), Buffer.from([0]));
  const s = host.store.createSession(), route = '/api/sessions/' + s.id;
  for (const fields of [
    { attachments: 'source.txt' }, { attachments: [null] }, { attachments: Array(7).fill('source.txt') },
    { prompt: 'Review @../outside.txt' }, { attachments: ['source.txt', 'missing.md'] },
    { prompt: '#agy Review @data.bin', isolatedWorktree: true },
  ]) {
    assert.equal((await request(route + '/prompt', 'POST', { prompt: 'Review the file', mode: 'plan', ...fields })).status, 400);
  }
  assert.equal(s.mode, 'auto');
  assert.equal(calls().length, 0);
  assert.equal(s.messages.length, 0);
  assert.equal((await request('/api/worktrees?' + new URLSearchParams({ workspace }))).body.worktrees.length, 1);
  fs.writeFileSync(path.join(workspace, 'source.txt'), 'explicitly attached working copy');
  const delegated = await request(route + '/prompt', 'POST', { prompt: '#agy Inspect @source.txt', isolatedWorktree: true });
  assert.equal(delegated.status, 200);
  const child = host.store.getSession(delegated.body.children[0].id);
  await waitFor(() => child.status === 'idle');
  assert.ok(calls()[0].prompt.includes('explicitly attached working copy'));
  assert.equal(fs.readFileSync(path.join(child.workspace, 'source.txt'), 'utf8'), 'baseline\n');
  // On the empty canvas the picker shows the project before the first send creates a checkout.
  fs.writeFileSync(path.join(workspace, 'working.md'), 'source-only note');
  const isolated = (await request('/api/sessions', 'POST', { workspace, isolatedWorktree: true })).body.session;
  const isolatedPrompt = '/api/sessions/' + isolated.id + '/prompt';
  const first = { prompt: 'Consult @working.md', attachmentWorkspace: workspace };
  assert.equal((await request(isolatedPrompt, 'POST', { ...first, attachmentWorkspace: child.workspace })).status, 400);
  assert.equal((await request(isolatedPrompt, 'POST', first)).status, 200);
  await waitFor(() => host.store.getSession(isolated.id).status === 'idle');
  assert.equal(calls().at(-1).cwd, isolated.workspace);
  assert.ok(calls().at(-1).prompt.includes('source-only note'));
  assert.equal((await request(isolatedPrompt, 'POST', first)).status, 400);
});

test('recipes validate creates and edits, protect built-ins, and persist custom prompts and deletions', async t => {
  const { request, dataDir } = await fixture(t);
  const recipes = (await request('/api/recipes')).body.recipes;
  assert.deepEqual(recipes.map(r => r.name), ['review', 'test', 'fix', 'plan', 'diff', 'arena']);
  assert.ok(recipes.every(r => r.builtin && r.prompt));
  const post = fields => request('/api/recipes', 'POST', fields);
  for (const fields of [{}, { name: 'bad name', prompt: 'p' }, { name: 'plan', prompt: 'p' },
    { name: '../x', prompt: 'p' }, { name: 'q', prompt: '  ' }, { name: 'q', prompt: null },
    { name: 'q', prompt: 'x'.repeat(4001) }, { name: 'x'.repeat(33), prompt: 'p' }, { name: 'x', prompt: 'p', id: 'plan' }]) {
    assert.equal((await post(fields)).status, 400);
  }
  const created = await post({ name: '/notes', prompt: 'Draft notes.\nKeep the bullet list.' });
  assert.equal(created.status, 201);
  const { recipe } = created.body;
  assert.equal(recipe.name, 'notes');
  assert.equal((await post({ name: 'notes', prompt: 'duplicate' })).status, 400);
  assert.equal((await post({ id: recipe.id, name: 'fixed', prompt: ' ' })).status, 400);
  assert.deepEqual(new HostStore(dataDir).listRecipes().at(-1), recipe);
  const edit = await post({ id: recipe.id, name: 'release', prompt: 'Updated\ninstructions' });
  assert.equal(edit.status, 200);
  assert.deepEqual((await request('/api/recipes')).body.recipes.at(-1), edit.body.recipe);
  assert.deepEqual(new HostStore(dataDir).listRecipes().at(-1), edit.body.recipe);
  assert.equal((await request('/api/recipes/plan', 'DELETE')).status, 400);
  assert.equal((await request('/api/recipes/' + recipe.id, 'DELETE')).status, 200);
  assert.equal((await request('/api/recipes/' + recipe.id, 'DELETE')).status, 404);
  assert.deepEqual(new HostStore(dataDir).listRecipes(), recipes);
});

test('slash commands expand custom prompts, /plan selects Plan mode and /arena launches comparison lanes', async t => {
  const { request, host, calls } = await recordingHost(t);
  const s = host.store.createSession(), route = '/api/sessions/' + s.id;
  await request('/api/recipes', 'POST', { name: 'outline', prompt: 'Summarize the repository.' });
  await request(route + '/prompt', 'POST', { prompt: '/outline use bullet points' });
  await waitFor(() => s.status === 'idle');
  assert.equal(calls()[0].prompt, 'Summarize the repository.\n\nuse bullet points');
  assert.equal(s.messages[0].content, '/outline use bullet points');
  await request(route + '/prompt', 'POST', { prompt: '/plan support offline mode', mode: 'auto' });
  await waitFor(() => s.status === 'idle');
  assert.equal(calls()[1].mode, 'plan');
  assert.ok(calls()[1].prompt.endsWith('support offline mode'));
  assert.equal(s.messages.at(-1).approval.status, 'pending');
  const arena = host.store.createSession({ harness: 'demo' });
  const result = await request('/api/sessions/' + arena.id + '/prompt', 'POST', { prompt: '/arena Compare approaches.' });
  assert.equal(result.status, 200);
  assert.equal(result.body.arena, true);
  assert.equal(result.body.children.length, 3);
  assert.equal(result.body.children[0].messages[0].content, 'Compare approaches.');
});

test('a pending plan survives host restart and a failed save; retrying launches exactly one execution', async t => {
  const { host, workspace, dataDir, request, calls } = await recordingHost(t);
  const s = host.store.createSession({ mode: 'plan' });
  const route = '/api/sessions/' + s.id;
  const { assistantMsg } = (await request(route + '/prompt', 'POST', { prompt: 'Plan a migration' })).body;
  await waitFor(() => s.status === 'idle');
  await host.close();
  const restarted = await createHostServer({ port: 0, workspace, dataDir, demo: false });
  try {
    const resumed = restarted.store.getSession(s.id), save = restarted.store.save;
    assert.equal(resumed.messages[1].approval.status, 'pending');
    const decide = decision => fetch('http://127.0.0.1:' + restarted.port + route + '/approve', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messageId: assistantMsg.id, decision }),
    });
    restarted.store.save = () => { throw new Error('Snapshot unavailable'); };
    for (const decision of ['approve', 'reject']) {
      assert.equal((await decide(decision)).ok, false);
      assert.equal(resumed.messages.length, 2);
      assert.equal(resumed.status, 'idle');
      assert.equal(resumed.mode, 'plan');
      assert.equal(resumed.messages[1].approval.status, 'pending');
    }
    assert.throws(() => restarted.store.saveRecipe({ name: 'retry', prompt: 'Try once.' }), /Snapshot unavailable/);
    assert.equal(restarted.store.listRecipes().length, 6);
    restarted.store.save = save;
    assert.equal((await decide('approve')).status, 200);
    await waitFor(() => resumed.status === 'idle');
    assert.deepEqual(calls().map(c => c.mode), ['plan', 'auto']);
    assert.equal(new HostStore(dataDir).getSession(s.id).messages[1].approval.status, 'approved');
  } finally { await restarted.close(); }
});

test('Claude and Codex use their planning and edit flags and receive the approved text without native conversation memory', async t => {
  const { host, request, calls } = await recordingHost(t);
  for (const [harness, planning, editing] of [['claude', 'plan', 'acceptEdits'], ['codex', 'read-only', 'workspace-write']]) {
    const s = host.store.createSession({ harness, mode: 'plan' }), route = '/api/sessions/' + s.id;
    await request(route + '/prompt', 'POST', { prompt: 'Design this change.' });
    await waitFor(() => s.status === 'idle');
    const plan = s.messages.at(-1);
    assert.equal(plan.approval.status, 'pending');
    assert.equal(calls().at(-1).mode, planning);
    await request(route + '/approve', 'POST', { messageId: plan.id, mode: 'accept-edits', decision: 'approve' });
    await waitFor(() => s.status === 'idle');
    assert.equal(calls().at(-1).mode, editing);
    assert.ok(calls().at(-1).prompt.includes(plan.content));
  }
});

function execStream(host, workspace, command, options = {}) {
  return fetch(`http://127.0.0.1:${host.port}/api/exec`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ workspace, command }), signal: AbortSignal.timeout(7000), ...options,
  });
}

test('exec POST streams ordered lifecycle events, live UTF-8 stdout/stderr and the actual exit code', async t => {
  const { workspace, host } = await fixture(t, { demo: false });
  // The second write waits for a file created by the consumer of the first
  // event. A server that buffers everything until exit cannot pass this test.
  fs.writeFileSync(path.join(workspace, 'probe.cjs'), `
    const fs = require('node:fs');
    console.log(process.cwd());
    const wait = setInterval(() => {
      if (!fs.existsSync('continue')) return;
      clearInterval(wait);
      const bytes = Buffer.from('终端');
      process.stderr.write(bytes.subarray(0, 2));
      setTimeout(() => { process.stderr.write(bytes.subarray(2)); process.exitCode = 7; }, 30);
    }, 20);
  `);
  const response = await execStream(host, workspace, 'node probe.cjs');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const events = [], chunks = { stdout: '', stderr: '' };
  await readExecStream(response, (event, data) => {
    events.push({ event, data });
    if (event === 'exec_output') {
      chunks[data.stream] += data.text;
      if (data.stream === 'stdout') fs.writeFileSync(path.join(workspace, 'continue'), 'go');
    }
  });
  assert.equal(events[0].event, 'exec_started');
  const { id } = events[0].data;
  assert.ok(id);
  assert.equal(events[0].data.demo, false);
  assert.equal(chunks.stdout.trim(), fs.realpathSync(workspace));
  assert.equal(chunks.stderr, '终端');
  assert.ok(events.every(e => e.data.id === id));
  assert.deepEqual(events.at(-1), { event: 'exec_done', data: { id, exitCode: 7, signal: null, reason: 'failed' } });
});

test('JSON exec publishes SSE events and stop terminates the command and its child before releasing a checkout', async t => {
  const { workspace, request, host } = await fixture(t, { demo: false });
  initRepo(workspace);
  const tree = (await request('/api/worktrees', 'POST', { workspace, slug: 'terminal' })).body.worktree;
  const events = await listenEvents(host);
  try {
    const command = `node -e "console.log(process.pid,process.cwd());setInterval(()=>{},1000)"`;
    const started = await request('/api/exec', 'POST', { workspace: tree.path, command });
    assert.equal(started.status, 202);
    const { id } = started.body;
    const next = name => untilEvent(events, (event, data) => event === name && data.id === id);
    assert.equal((await next('exec_started')).command, command);
    const output = await next('exec_output');
    const pid = Number(output.text.split(' ')[0]);
    assert.ok(pid > 0 && output.text.trimEnd().endsWith(tree.path));
    const cleanup = () => request('/api/worktrees/cleanup', 'POST', { path: tree.path });
    assert.equal((await cleanup()).status, 409);
    assert.equal((await request('/api/exec/' + id + '/stop', 'POST')).status, 200);
    assert.equal((await next('exec_done')).reason, 'stopped');
    await waitFor(() => { try { process.kill(pid, 0); return false; } catch (err) { return err.code === 'ESRCH'; } });
    assert.equal((await cleanup()).status, 200);
    assert.equal((await request('/api/exec/' + id + '/stop', 'POST')).status, 404);
  } finally { events.close(); }
});

test('exec accepts only explicit registered roots or owned worktrees, including after links or Git registrations change', async t => {
  const { workspace, tmp, request } = await fixture(t);
  initRepo(workspace);
  const start = ws => request('/api/exec', 'POST', { workspace: ws, command: 'git status' });
  const sibling = path.join(tmp, 'other');
  fs.mkdirSync(sibling);
  for (const ws of [sibling, tmp, '.', '', undefined, workspace + '/../nebula workspace']) {
    assert.equal((await start(ws)).status, 400);
  }
  const alias = path.join(tmp, 'alias');
  fs.symlinkSync(workspace, alias);
  await request('/api/workspaces', 'POST', { path: alias });
  fs.unlinkSync(alias);
  fs.symlinkSync(sibling, alias);
  assert.equal((await start(alias)).status, 400);
  const tree = (await request('/api/worktrees', 'POST', { workspace, slug: 'replaced' })).body.worktree;
  repoGit(workspace, 'worktree', 'remove', tree.path);
  repoGit(workspace, 'worktree', 'add', '-q', '--detach', tree.path);
  assert.equal((await start(tree.path)).status, 400);
  for (const command of [null, '', '  ', 'x\0y', '猫'.repeat(1400)]) {
    assert.equal((await request('/api/exec', 'POST', { workspace, command })).status, 400);
  }
});

test('demo exec simulates every preset and arbitrary input without running shell commands', async t => {
  const { workspace, host } = await fixture(t);
  const marker = path.join(workspace, 'marker');
  for (const [command, pattern] of [
    ['npm test', /tests passed/], ['git status', /working tree clean/], ['git log -n 5', /Start demo workspace/],
    ['echo example > marker', /Custom command/], ['git status && echo anything > marker', /Custom command/],
  ]) {
    const events = [];
    await readExecStream(await execStream(host, workspace, command), (event, data) => events.push({ event, data }));
    assert.equal(events[0].data.demo, true);
    assert.equal(events.at(-1).data.exitCode, 0);
    assert.match(events.filter(e => e.event === 'exec_output').map(e => e.data.text).join(''), pattern);
    assert.equal(fs.existsSync(marker), false);
  }
});

test('exec rejects cross-origin browser requests and enforces a bounded output budget', async t => {
  const { workspace, host } = await fixture(t, { demo: false });
  const route = 'http://127.0.0.1:' + host.port + '/api/exec';
  const post = headers => fetch(route, { method: 'POST', headers, body: JSON.stringify({ workspace, command: 'pwd' }) });
  assert.equal((await post({ Origin: 'https://other.invalid', 'Content-Type': 'application/json' })).status, 403);
  assert.equal((await post({ 'Content-Type': 'text/plain' })).status, 415);
  let bytes = 0, done;
  await readExecStream(await execStream(host, workspace, 'node -e "process.stdout.write(Buffer.alloc(400000,65))"'), (event, data) => {
    if (event === 'exec_output') bytes += Buffer.byteLength(data.text);
    if (event === 'exec_done') done = data;
  });
  assert.equal(bytes, 256 * 1024);
  assert.equal(done.reason, 'output_limit');
});

test('exec timeout, simultaneous command limit and host shutdown settle every command exactly once', async t => {
  const manager = createExecManager({ timeoutMs: 150 });
  t.after(() => manager.close());
  const first = new Promise(resolve => manager.start(process.cwd(), 'node -e "setInterval(()=>{},1000)"',
    (event, data) => { if (event === 'exec_done') resolve(data); }));
  assert.equal((await first).reason, 'timeout');
  const completed = [];
  for (let i = 0; i < 4; i++) manager.start(process.cwd(), 'node -e "setInterval(()=>{},1000)"',
    (event, data) => { if (event === 'exec_done') completed.push(data); });
  assert.throws(() => manager.start(process.cwd(), 'pwd', () => {}), /busy/);
  await manager.close();
  assert.equal(new Set(completed.map(r => r.id)).size, 4);
  assert.equal(completed.length, 4);
  assert.ok(completed.every(r => r.reason === 'stopped'));
  assert.throws(() => manager.start(process.cwd(), 'pwd', () => {}), /busy/);
});

test('disconnecting a private terminal stream stops the running process', async t => {
  const { host, workspace } = await fixture(t, { demo: false });
  const controller = new AbortController();
  const response = await execStream(host, workspace, 'node -e "console.log(process.pid); setInterval(()=>{},1000)"', { signal: controller.signal });
  const timeout = setTimeout(() => controller.abort(), 5000);
  let pid;
  try {
    await readExecStream(response, (event, data) => {
      if (event === 'exec_output') { pid = Number(data.text.trim()); controller.abort(); }
    });
  } catch (err) { assert.equal(err.name, 'AbortError'); }
  finally { clearTimeout(timeout); }
  assert.ok(pid > 0);
  await waitFor(() => { try { process.kill(pid, 0); return false; } catch (err) { return err.code === 'ESRCH'; } });
});

test('file explorer excludes macOS bundles, disk images and build directories from search, links and direct reads', async t => {
  const { workspace, request } = await fixture(t);
  const paths = ['mac/Release.APP/Contents/Info.plist', 'app.dmg', 'coverage/results.txt', 'build/a.js', 'target/debug/info.txt', '.next/types/a.ts'];
  for (const file of [...paths, 'build-tools/target.js', 'mac/App.swift']) {
    fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true });
    fs.writeFileSync(path.join(workspace, file), 'source');
  }
  fs.symlinkSync('mac/Release.APP', path.join(workspace, 'alias'));
  assert.deepEqual((await request('/api/files')).body.files.sort(), ['build-tools/target.js', 'mac/App.swift']);
  assert.deepEqual((await request('/api/files?q=Info')).body.files, []);
  for (const file of [...paths, 'alias/Contents/Info.plist']) {
    assert.equal((await request('/api/file?' + new URLSearchParams({ workspace, path: file }))).status, 400);
  }
});

test('English and Chinese catalogs have identical nonempty keys, placeholders and predictable locale selection', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  for (const [key, english] of Object.entries(en)) {
    assert.ok(english.trim() && zh[key].trim(), key);
    const tokens = value => (value.match(/\{\w+\}/g) || []).sort();
    assert.deepEqual(tokens(zh[key]), tokens(english), key);
  }
  const shell = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const identifiers = new Set(['Studio · Alt+V', 'Antigravity Native · Alt+V', 'release-notes']);
  for (const [, label] of shell.matchAll(/(?:aria-label|title|placeholder)="([^"]+)"/g)) {
    assert.ok(identifiers.has(label) || Object.hasOwn(zh, label), 'Untranslated shell label: ' + label);
  }
  for (const key of ['Workspace terminal', 'Plan ready for approval', 'D-one Tasks', 'Arena compare', 'Copy output',
    'Review @README.md / /review', 'Start dictation', 'Ecosystem', 'Inspect worktree', 'Switch language · EN / 中文']) {
    assert.notEqual(en[key], zh[key], key);
  }
  assert.equal(detectLanguage(null, 'zh-Hant-TW'), 'zh');
  assert.equal(detectLanguage('fr', 'ZH-cn'), 'zh');
  assert.equal(detectLanguage(null, 'ja-JP'), 'en');
  assert.equal(detectLanguage('en', 'zh-CN'), 'en');
  try {
    setLanguage('zh');
    assert.equal(tr('Remove {name}', { name: 'A.js' }), '移除 A.js');
    setLanguage('en');
    assert.equal(tr('Remove {name}', { name: 'A.js' }), 'Remove A.js');
  } finally { setLanguage('en'); }
});

test('UTF-8 picker and host reject malformed or oversized snippets and keep local and @file captures distinct through approval', async t => {
  const { workspace, host, request, calls } = await recordingHost(t);
  const file = bytes => ({ name: '笔记.md', size: bytes.length, arrayBuffer: async () => Uint8Array.from(bytes).buffer });
  const good = await readSnippet(file(Buffer.from('\uFEFF中文\nconst a = 1;')));
  assert.deepEqual(good, { name: '笔记.md', content: '中文\nconst a = 1;' });
  for (const bad of [[0xff, 0xfe], [0], Buffer.alloc(16 * 1024 + 1, 65)]) await assert.rejects(readSnippet(file(bad)));
  await assert.rejects(readSnippet({ ...file(Buffer.from('%PDF-1.4')), name: 'binary.pdf' }));
  fs.writeFileSync(path.join(workspace, '笔记.md'), 'workspace copy');
  const s = host.store.createSession();
  const base = '/api/sessions/' + s.id;
  const send = snippets => request(base + '/prompt', 'POST', { prompt: '/plan review @笔记.md', snippets });
  for (const bad of ['bad', Array(7).fill(good), [{ name: '../index.js', content: 'safe' }], [{ ...good, content: '\0' }], [{ ...good, content: '猫'.repeat(5500) }]]) {
    assert.equal((await send(bad)).status, 400);
    assert.equal(s.messages.length, 0);
  }
  assert.equal((await send([good])).status, 200);
  await waitFor(() => s.status === 'idle');
  assert.deepEqual(s.messages[0].attachments.map(f => f.content).sort(), [good.content, 'workspace copy'].sort());
  fs.unlinkSync(path.join(workspace, '笔记.md'));
  await request(base + '/approve', 'POST', { messageId: s.messages[1].id, decision: 'approve' });
  await waitFor(() => calls().length === 2 && s.status === 'idle');
  assert.ok(calls().every(call => call.prompt.includes(good.content) && call.prompt.includes('workspace copy')));
  assert.equal((await request(base + '/export?format=json')).body.messages[0].attachments[0].source, 'local');
});

test('one-click demo fixture supports real worktrees and README review when launched in an empty directory', async t => {
  const { workspace, request, host } = await fixture(t);
  const lookup = (example, ws = workspace) => request('/api/demo/workspace', 'POST', { workspace: ws, example });
  const examples = await Promise.all(['worktrees', 'review'].map(example => lookup(example)));
  const sample = examples[0].body.workspace;
  assert.ok(sample && sample !== workspace);
  assert.equal(examples[1].body.workspace, sample);
  assert.deepEqual(fs.readdirSync(workspace), []);
  const { session } = (await request('/api/sessions', 'POST', { workspace: sample })).body;
  const url = '/api/sessions/' + session.id + '/prompt';
  const compare = await request(url, 'POST', { prompt: '#claude #codex Review session persistence.', isolatedWorktree: true });
  assert.deepEqual(compare.body.children.map(c => c.harness), ['claude', 'codex']);
  assert.equal(new Set(compare.body.children.map(c => c.worktree.path)).size, 2);
  const review = await request(url, 'POST', { prompt: '/review @README.md' });
  assert.match(review.body.session.messages.at(-2).attachments[0].content, /Session notebook/);
  const parent = host.store.getSession(session.id);
  await waitFor(() => parent.status === 'idle');
  assert.match(parent.messages.at(-1).content, /README review/);
  assert.deepEqual(parent.messages.at(-1).tools.map(tool => tool.summary), ['README.md']);
  assert.equal((await lookup('worktrees', sample)).body.workspace, sample);
  fs.writeFileSync(path.join(workspace, 'README.md'), 'Original project');
  assert.equal((await lookup('review')).body.workspace, workspace);
});

async function waitForGoal(host, id, phase) {
  const deadline = Date.now() + 20000;
  while (host.store.getGoal(id).phase !== phase) {
    const goal = host.store.getGoal(id);
    assert.ok(Date.now() < deadline && goal.phase !== 'needs_human', goal.pendingQuestion || goal.phase);
    await new Promise(resolve => setTimeout(resolve, 40));
  }
}

async function startGoal(request, fields) {
  const created = await request('/api/goals', 'POST', { prompt: 'Preserve loaded settings', ...fields });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { goal } = created.body;
  assert.equal(goal.phase, 'queued');
  const route = '/api/goals/' + goal.id;
  const started = await request(route + '/start', 'POST');
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.goal.phase, 'planning');
  return { id: goal.id, route, goal };
}

test('persistent demo reuses an isolated Codex session, verifies, retries and saves the final checkpoint', async t => {
  const { host, request, dataDir, workspace } = await fixture(t);
  initRepo(workspace);
  const { goal, id, route } = await startGoal(request, {
    workspace, mode: 'persistent', harness: 'codex', isolatedWorktree: true,
    reviewerHarness: 'claude', doneCriteria: 'Saved flags survive', verifyCommand: 'git status',
  });
  assert.equal(goal.maxIterations, 5);
  assert.equal(goal.deadlineMinutes, 60);
  assert.equal((await request(route + '/start', 'POST')).status, 409);
  assert.equal((await request(route, 'DELETE')).status, 409);
  await waitForGoal(host, id, 'done');
  const saved = new HostStore(dataDir).getGoal(id);
  assert.equal(saved.iteration, 2);
  assert.ok(Date.parse(saved.deadlineAt) > Date.parse(saved.startedAt));
  assert.ok(saved.worktreePath && saved.worktreePath !== goal.workspace);
  assert.equal(host.store.getSession(saved.sessionId).workspace, saved.worktreePath);
  assert.equal(host.store.getSession(saved.sessionId).effort, 'persistent');
  assert.match(saved.lastVerifyOutput, /PASS.*[\s\S]+claude/);
  const phases = saved.checkpoints.map(entry => entry.phase);
  assert.deepEqual([...new Set(phases)], ['queued', 'planning', 'executing', 'verifying', 'retrying', 'done']);
  assert.deepEqual(saved.checkpoints.filter(entry => entry.phase === 'executing').map(entry => entry.sessionId), [saved.sessionId, saved.sessionId]);
  const turns = host.store.getSession(saved.sessionId).messages.filter(message => message.role === 'user');
  assert.equal(turns.length, 2);
  assert.match(turns[1].content, /Round-trip test lost/);
  assert.equal((await request(route + '/resume', 'POST')).status, 409);
});

test('persistent budget gate allows a human note and a fresh budget in the same session', async t => {
  const { host, request } = await fixture(t);
  const { id, route } = await startGoal(request, { mode: 'persistent', maxIterations: 1 });
  await waitFor(() => host.store.getGoal(id).phase === 'needs_human');
  const gate = host.store.getGoal(id);
  assert.match(gate.pendingQuestion, /Verification failed/);
  assert.equal(gate.iteration, 1);
  assert.equal((await request(route + '/resume', 'POST', { note: 'Retain old values.' })).status, 200);
  await waitFor(() => host.store.getGoal(id).phase === 'done');
  assert.equal(host.store.getGoal(id).sessionId, gate.sessionId);
  assert.match(host.store.getSession(gate.sessionId).messages.filter(message => message.role === 'user').at(-1).content, /Retain old values/);
});

test('workspace verification uses the bounded live terminal and only passes after the failed check is repaired', async t => {
  const { host, workspace } = await fixture(t);
  const { store } = host;
  const session = store.createSession({ workspace });
  const terminal = createExecManager();
  t.after(() => terminal.close());
  const prompts = [];
  const engine = createPersistentEngine({
    store, broadcast() {}, terminal, activeRuns: new Map(), preparing: new Set(),
    prepare: async () => session, validate: async () => workspace,
    execute(target, prompt, { onFinish }) {
      prompts.push(prompt);
      if (prompts.length === 2) fs.writeFileSync(path.join(target.workspace, 'fixed.txt'), 'ok');
      onFinish({ ok: true, text: 'Checked settings' });
    },
  });
  const goal = engine.create({ prompt: 'Repair a test', mode: 'persistent', verifyCommand: 'test -f fixed.txt || (echo missing && exit 1)' });
  engine.launch(goal.id, 'start');
  await engine.wait(goal.id);
  assert.equal(engine.get(goal.id).phase, 'done');
  assert.match(prompts[1], /missing/);
  assert.equal(prompts.length, 2);
});

test('goal recovery never relaunches an interrupted run and rolls back failed checkpoint writes', async t => {
  const { host, dataDir, request } = await fixture(t);
  const { goal } = (await request('/api/goals', 'POST', { prompt: 'Recover', mode: 'persistent' })).body;
  const session = host.store.createSession({});
  host.store.checkpointGoal(goal.id, { iteration: 2, phase: 'executing', sessionId: session.id }, 'Before input');
  const restarted = new HostStore(dataDir);
  const recovered = restarted.getGoal(goal.id);
  assert.equal(recovered.phase, 'needs_human');
  assert.match(recovered.pendingQuestion, /restarted/);
  assert.equal(recovered.checkpoints.at(-2).summary, 'Before input');
  assert.equal(recovered.iteration, 2);
  assert.equal(restarted.getSession(session.id).messages.length, 0);
  assert.deepEqual(new HostStore(dataDir).getGoal(goal.id), recovered);
  restarted.save = () => { throw new Error('No space'); };
  assert.throws(() => restarted.checkpointGoal(goal.id, { phase: 'done' }, 'Never'), /No space/);
  assert.equal(restarted.getGoal(goal.id), recovered);
});

test('pause and deadline abort even in-flight runs without a late success', async t => {
  const { host, request } = await fixture(t);
  const { id, route } = await startGoal(request, { mode: 'persistent' });
  await waitFor(() => host.store.getGoal(id).phase === 'executing');
  assert.equal((await request(route + '/pause', 'POST')).body.goal.phase, 'needs_human');
  const timed = await startGoal(request, { mode: 'persistent', deadlineMinutes: .002 });
  await waitFor(() => host.store.getGoal(timed.id).phase === 'needs_human');
  assert.equal(host.store.getGoal(timed.id).gate, 'deadline');
  assert.equal(host.store.getGoal(id).gate, 'paused');
  assert.equal(host.store.getSession(host.store.getGoal(id).sessionId).messages.at(-1).status, 'stopped');
});

test('persistent CLI effort is Codex-only and coexists with sandbox policy', () => {
  for (const fields of [{ effort: 'persistent', mode: 'accept-edits' }, { mode: 'persistent' }]) {
    const { args } = buildCliCommand('codex', 'codex', 'goal', fields);
    assert.deepEqual(args.slice(2, 4), ['-c', 'model_reasoning_effort=persistent']);
    if (fields.effort) assert.ok(args.includes('workspace-write'));
  }
  for (const harness of ['agy', 'claude', 'gemini', 'grok', 'muse', 'dsh']) {
    assert.ok(!buildCliCommand(harness, harness, 'goal', {}).args.includes('model_reasoning_effort=persistent'));
  }
});

test('two SSE clients receive create, update and delete, with goals in reconnect snapshots', async t => {
  const { host, request } = await fixture(t);
  const streams = await Promise.all([listenEvents(host), listenEvents(host)]);
  t.after(() => streams.forEach(stream => stream.close()));
  const { goal } = (await request('/api/goals', 'POST', { prompt: 'Synchronize' })).body;
  const route = '/api/goals/' + goal.id;
  assert.equal((await request(route, 'PATCH', { title: 'Changed' })).status, 200);
  assert.equal((await request('/api/goals')).body.goals[0].title, 'Changed');
  const reconnect = await listenEvents(host);
  await reconnect.next();
  assert.equal((await reconnect.next()).data.goals[0].title, 'Changed');
  reconnect.close();
  assert.equal((await request(route, 'DELETE')).status, 200);
  for (const stream of streams) {
    const messages = [];
    while (messages.length < 3) {
      const message = await stream.next();
      if (message.event.startsWith('goal_')) messages.push(message);
    }
    assert.deepEqual(messages.map(entry => entry.event), ['goal_created', 'goal_updated', 'goal_deleted']);
    assert.equal(messages[1].data.goal.title, 'Changed');
    assert.equal(messages[2].data.id, goal.id);
  }
});

test('goals and computer use enforce origin, pairing, workspace and immutable control fields', async t => {
  const { host, request, tmp } = await fixture(t);
  for (const route of ['/api/goals', '/api/skydive/action', '/api/skydive/stop']) {
    const response = await fetch('http://127.0.0.1:' + host.port + route, { method: 'POST', headers: { Origin: 'https://elsewhere.invalid' } });
    assert.equal(response.status, 403);
  }
  for (const fields of [{ workspace: tmp }, { maxIterations: 0 }, { deadlineMinutes: -1 }, { harness: 'unknown' }, { safetyMode: 'always' }]) {
    assert.equal((await request('/api/goals', 'POST', { prompt: 'Check', ...fields })).status, 400);
  }
  const { goal } = (await request('/api/goals', 'POST', { prompt: 'Check' })).body;
  assert.equal((await request('/api/goals/' + goal.id, 'PATCH', { phase: 'done' })).status, 400);
  const status = await new Promise(resolve => http.get({ hostname: '127.0.0.1', port: host.port, path: '/api/goals', headers: { Host: 'external.invalid' } }, res => resolve(res.statusCode)));
  assert.equal(status, 401);
});

test('Skydive parses deterministic actions, validates input and gates risky commands in every mode', () => {
  assert.deepEqual(parseSkydiveCommand('open Safari'), { type: 'open_app', app: 'Safari' });
  assert.deepEqual(parseSkydiveCommand('press cmd+t'), { type: 'press', key: 'cmd+t' });
  assert.deepEqual(parseSkydiveCommand('double click 10 20'), { type: 'double_click', x: 10, y: 20 });
  assert.deepEqual(parseSkydiveCommand('scroll down'), { type: 'scroll', direction: 'down', amount: 3 });
  assert.deepEqual(parseSkydiveCommand('type Hello world'), { type: 'type', text: 'Hello world' });
  assert.equal(parseSkydiveCommand('unrecognized'), null);
  for (const command of ['open /tmp/demo', 'press cmd+badkey', 'wait 30000', 'click -1 999']) assert.throws(() => normalizeAction(command));
  for (const mode of ['dry-run', 'guide', 'drive', 'background']) {
    for (const risk of ['send', 'submit', 'delete', 'purchase', 'pay', 'password', 'sudo', 'git push', '发送', '支付']) {
      assert.ok(requiresApproval(normalizeAction('type ' + risk), '', mode));
    }
    assert.ok(requiresApproval(normalizeAction('press cmd+enter'), '', mode));
  }
});

test('dry-run and guide have no input, with explicit approval required even for direct simulated actions', async t => {
  const local = createSkydive();
  const signal = new AbortController().signal;
  const action = normalizeAction('click 15 22');
  for (const mode of ['dry-run', 'guide']) {
    const result = await local.perform(action, mode, signal);
    assert.equal(result.preview, true);
    assert.match(result.instruction, /15 22/);
  }
  await assert.rejects(local.perform(normalizeAction('type delete'), 'dry-run', signal), /approval/);
  local.close();
  const { host, request } = await fixture(t);
  const run = command => request('/api/skydive/action', 'POST', { command, approved: true });
  const first = await run('open Safari');
  assert.equal(first.body.mode, 'dry-run');
  assert.equal(first.body.simulated, true);
  for (const risk of ['send', 'delete', 'pay', 'password', 'git push']) {
    const { body } = await run('type ' + risk);
    assert.equal(body.phase, 'needs_human');
    assert.equal(body.goal.lastAction, undefined);
    const route = '/api/goals/' + body.goalId;
    assert.equal((await request(route + '/resume', 'POST')).status, 409);
    assert.equal((await request(route, 'PATCH', { safetyMode: 'drive' })).status, 400);
    assert.equal((await request(route + '/approve', 'POST', { decision: 'reject' })).body.goal.phase, 'stopped');
    assert.equal(host.store.getGoal(body.goalId).pendingAction, null);
  }
});

test('offline Skydive observes, pauses for mobile approval, checks the screen and never sends real input', async t => {
  const { host, request } = await fixture(t);
  const doctor = (await request('/api/skydive/doctor')).body;
  assert.ok(doctor.demo && doctor.ok && doctor.screenRecording && doctor.accessibility);
  assert.equal(doctor.links.accessibility, 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
  assert.equal(doctor.links.screenRecording, 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
  const { goal, route, id } = await startGoal(request, { skydive: true, prompt: 'Prepare a report.' });
  assert.equal(goal.mode, 'persistent');
  assert.equal(goal.safetyMode, 'dry-run');
  await waitFor(() => host.store.getGoal(id).phase === 'needs_human');
  const gate = host.store.getGoal(id);
  assert.equal(gate.pendingQuestion, 'Confirm sending summary?');
  assert.equal(gate.pendingAction.type, 'click');
  const frames = 'http://127.0.0.1:' + host.port + '/api/skydive/frames/';
  const res = await fetch(frames + gate.frameId);
  assert.match(res.headers.get('content-type'), /svg/);
  assert.match(await res.text(), /Demo/);
  assert.equal((await fetch(frames + '..%2fstate.json')).status, 404);
  assert.equal((await request(route + '/approve', 'POST', { decision: 'approve' })).status, 200);
  await waitFor(() => host.store.getGoal(id).phase === 'done');
  const finished = host.store.getGoal(id);
  assert.match(finished.lastVerifyOutput, /verify_screen/);
  assert.ok(finished.lastAction.simulated);
  assert.match(await (await fetch(frames + finished.frameId)).text(), /Summary sent/);
  const history = finished.checkpoints.map(entry => entry.summary).join('\n');
  for (const step of ['open_app', 'ax_inspect', 'click', 'type', 'verify_screen']) assert.ok(history.includes(step));
  assert.equal(history.match(/Send summary/g).length, 2);
  assert.equal((await request(route + '/approve', 'POST', { decision: 'approve' })).status, 409);
});

test('emergency stop aborts Skydive and agent loops and blocks late or repeated actions', async t => {
  const { host, request } = await fixture(t);
  const normal = await startGoal(request, { mode: 'persistent' });
  const session = host.store.createSession({});
  const sky = await startGoal(request, { skydive: true, sessionId: session.id, safetyMode: 'drive', prompt: 'Review mail' });
  await waitFor(() => host.store.getGoal(sky.id).phase === 'executing');
  const result = await request('/api/skydive/stop', 'POST');
  assert.deepEqual(result.body.stopped.sort(), [normal.id, sky.id].sort());
  await new Promise(resolve => setTimeout(resolve, 400));
  for (const { id, route } of [normal, sky]) {
    assert.equal(host.store.getGoal(id).phase, 'stopped');
    assert.equal((await request(route + '/resume', 'POST')).status, 409);
  }
  assert.equal(host.store.getGoal(sky.id).sessionId, session.id);
  assert.deepEqual((await request('/api/skydive/stop', 'POST')).body.stopped, []);
});

test('D-one and Skydive bilingual shell and action labels are present in both catalogs', () => {
  const source = fs.readFileSync(new URL('../public/done-view.js', import.meta.url), 'utf8');
  const keys = [...source.matchAll(/(?:tr\(|button\('[a-z]+', )'([^']+)'/g)].map(match => match[1]);
  keys.push('∞ Persistent', '⚡ Quick', 'Guide', 'Drive', 'Background', 'Dry-run', 'Done criteria', 'Running ∞', 'Needs You');
  for (const key of keys) assert.ok(en[key] && zh[key], key);
  assert.deepEqual(Object.keys(en), Object.keys(zh));
});

test('a separate reviewer can veto a passing command and the target receives feedback in the same checkout', async t => {
  const { host, tmp, workspace, request, calls } = await recordingHost(t);
  const reviewer = path.join(tmp, 'bin', 'claude');
  fs.writeFileSync(reviewer, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "const pass = fs.existsSync('reviewed');",
    "fs.writeFileSync('reviewed', JSON.stringify(process.argv.slice(2)));",
    "console.log(JSON.stringify({ type: 'result', result: pass ? 'PASS' : 'FAIL missing fixture' }));",
  ].join('\n'));
  const { id } = await startGoal(request, { mode: 'persistent', harness: 'codex', verifyCommand: 'echo passed', reviewerHarness: 'claude' });
  await waitForGoal(host, id, 'done');
  assert.equal(calls().length, 2);
  assert.match(calls()[1].prompt, /FAIL missing fixture/);
  assert.ok(calls().every(call => call.args.includes('model_reasoning_effort=persistent')));
  const args = JSON.parse(fs.readFileSync(path.join(workspace, 'reviewed'), 'utf8'));
  assert.ok(args.includes('plan'));
  assert.match(args[args.indexOf('-p') + 1], /passed/);
  assert.match(host.store.getGoal(id).lastVerifyOutput, /claude · PASS/);
});

test('restarting after an execution receipt resumes verification without repeating the target or completed command', async t => {
  const { host, workspace, dataDir, request, calls } = await recordingHost(t);
  const { goal } = (await request('/api/goals', 'POST', { prompt: 'Persist settings', mode: 'persistent', verifyCommand: 'touch repeated' })).body;
  const session = host.store.createSession({ workspace });
  host.store.checkpointGoal(goal.id, { phase: 'verifying', iteration: 1, sessionId: session.id, verificationPending: true,
    commandResult: { passed: true, output: 'Previously checked' }, lastSummary: 'Work finished' }, 'Saved the command result');
  await host.close();
  const next = await createHostServer({ port: 0, workspace, dataDir });
  try {
    assert.equal(next.store.getGoal(goal.id).phase, 'needs_human');
    const route = 'http://127.0.0.1:' + next.port + '/api/goals/' + goal.id + '/resume';
    const response = await fetch(route, { method: 'POST' });
    assert.equal(response.status, 200);
    await waitForGoal(next, goal.id, 'done');
    assert.match(next.store.getGoal(goal.id).lastVerifyOutput, /Previously checked/);
    assert.equal(fs.existsSync(path.join(workspace, 'repeated')), false);
    assert.deepEqual(calls(), []);
  } finally { await next.close(); }
});

test('GUI planner previews a sequence, enforces its budget, and refuses a stale human decision', async t => {
  const { host, tmp, request } = await recordingHost(t);
  const steps = [
    { type: 'open_app', app: 'Safari' }, { type: 'press', key: 'cmd+t' }, { type: 'type', text: 'send it' },
  ];
  const record = { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ steps }) } };
  fs.writeFileSync(path.join(tmp, 'bin', 'codex'), '#!/usr/bin/env node\nconsole.log(' + JSON.stringify(JSON.stringify(record)) + ');\n');
  const { id, route } = await startGoal(request, { skydive: true, safetyMode: 'guide', prompt: 'Draft an update', maxIterations: 2 });
  await waitFor(() => host.store.getGoal(id).phase === 'needs_human');
  const budget = host.store.getGoal(id);
  assert.equal(budget.step, 2);
  assert.equal(budget.gate, 'budget');
  assert.equal(budget.lastAction.preview, true);
  assert.equal(budget.instructions.length, 2);
  await request(route + '/resume', 'POST', { note: 'Continue previewing.' });
  await waitFor(() => host.store.getGoal(id).gate === 'approval');
  const gate = host.store.getGoal(id);
  assert.equal((await request(route + '/approve', 'POST', { decision: 'approve', gateId: budget.gateId })).status, 409);
  assert.equal((await request(route + '/approve', 'POST', { decision: 'approve', gateId: gate.gateId })).status, 200);
  await waitForGoal(host, id, 'done');
  assert.equal(host.store.getGoal(id).instructions.length, 3);
  assert.equal(host.store.getGoal(id).lastAction.preview, true);
});

test('Skydive frames are bounded and never resolve arbitrary paths', async () => {
  const sandbox = createSkydive({ demo: true });
  const signal = new AbortController().signal;
  const ids = [];
  for (let index = 0; index < 33; index++) {
    const result = await sandbox.perform({ type: 'screenshot' }, 'drive', signal);
    assert.ok(result.simulated);
    ids.push(result.frameId);
  }
  assert.equal(sandbox.frame(ids[0]), undefined);
  assert.equal(sandbox.frame(ids.at(-1)).mime, 'image/svg+xml');
  assert.equal(sandbox.frame('/etc/passwd'), undefined);
  sandbox.close();
  assert.equal(sandbox.frame(ids.at(-1)), undefined);
});
