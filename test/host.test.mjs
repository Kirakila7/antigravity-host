import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import { parseDelegation, buildHandoffPrompt } from '../src/delegation.js';
import { parseStreamJsonLine } from '../src/adapters.js';
import { parseAgyPlugins } from '../src/discovery.js';
import { generateQrMatrix, generateQrSvg } from '../src/qr.js';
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

test('SSE notifies an open parent when a child settles and supplies the latest cards on reconnect', async t => {
  const { host, request } = await fixture(t);
  const parent = host.store.createSession();
  async function listen() {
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
  const events = await listen();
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
  const reconnected = await listen();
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
