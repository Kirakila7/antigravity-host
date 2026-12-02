import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Native bridge to D-one Agent's local MCP Server (127.0.0.1:48920/mcp).
 * Lets AntigravityHost display your desktop D-one tasks, claim Top 1, and auto-check ✓ on completion.
 */

export function resolveDoneConfig(custom = {}) {
  let endpoint = custom.endpoint || 'http://127.0.0.1:48920/mcp';
  let token = custom.token || '';
  if (!token && custom.autoLoadLocalConfig !== false) {
    try {
      const cfgPath = path.join(os.homedir(), 'Library/Application Support/D-one-Agent/config.json');
      if (fs.existsSync(cfgPath)) {
        const disk = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        const port = Number(disk.mcpPort) || 48920;
        endpoint = `http://127.0.0.1:${port}/mcp`;
        if (disk.mcpToken) token = String(disk.mcpToken);
      }
    } catch {}
  }
  return { endpoint, token };
}

export async function callDoneMcpTool(toolName, args = {}, customConfig = {}) {
  const { endpoint, token } = resolveDoneConfig(customConfig);
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: Date.now(),
    method: 'tools/call',
    params: { name: toolName, arguments: args },
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);
  try {
    const resp = await fetch(endpoint, { method: 'POST', headers, body, signal: controller.signal });
    if (!resp.ok) {
      return { ok: false, error: `D-one MCP HTTP ${resp.status}`, endpoint };
    }
    const json = await resp.json();
    if (json.error) return { ok: false, error: json.error.message || 'D-one RPC error', endpoint };
    const content = json?.result?.content?.[0]?.text;
    if (json?.result?.isError) {
      return { ok: false, error: content || 'D-one tool error', endpoint };
    }
    const parsed = content ? JSON.parse(content) : {};
    if (parsed?.ok === false) return { ok: false, error: parsed.error || 'D-one task update failed', endpoint };
    return { ok: true, data: parsed, endpoint };
  } catch (err) {
    return { ok: false, error: err?.message || 'D-one Agent 未运行或未开启 MCP', endpoint };
  } finally {
    clearTimeout(timer);
  }
}
