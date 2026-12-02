import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { parseDelegation, buildHandoffPrompt } from '../src/delegation.js';
import { parseStreamJsonLine } from '../src/adapters.js';
import { parseAgyPlugins } from '../src/discovery.js';
import { generateQrMatrix, generateQrSvg } from '../src/qr.js';
import { HostStore } from '../src/store.js';
import { createHostServer } from '../src/server.js';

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
