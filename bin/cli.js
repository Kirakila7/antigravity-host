#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createHostServer } from '../src/server.js';
import { getLanAddresses } from '../src/discovery.js';

function parseArgs(argv) {
  const opts = { port: 4173, lan: false, open: false, demo: false, workspace: process.cwd(), help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--lan') opts.lan = true;
    else if (a === '--open') opts.open = true;
    else if (a === '--demo') opts.demo = true;
    else if (a === '-p' || a === '--port') opts.port = Number(argv[++i]) || 4173;
    else if (a === '-w' || a === '--workspace') opts.workspace = argv[++i] || process.cwd();
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));

if (opts.help) {
  console.log(`AntigravityHost v0.5.0 — Local Multi-Agent Host for Google Antigravity (agy)

Usage:
  antigravity-host [options]

Options:
  -p, --port <port>      Port to listen on (default: 4173)
  --lan                  Bind 0.0.0.0 so iPhone/Android PWA on your Wi-Fi/Tailscale can connect (token protected)
  -w, --workspace <dir>  Default workspace directory (default: cwd)
  --demo                 Run in built-in streaming simulation mode (zero auth / offline demo)
  --open                 Open the web console automatically in your browser
  -h, --help             Show this help
`);
  process.exit(0);
}

const host = opts.lan ? '0.0.0.0' : '127.0.0.1';
const instance = await createHostServer({
  port: opts.port,
  host,
  workspace: opts.workspace,
  demo: opts.demo,
});

const localUrl = `http://127.0.0.1:${instance.port}/`;
console.log(`\n  ✦ AntigravityHost v0.5.0 is live${opts.demo ? ' (DEMO MODE)' : ''}`);
console.log(`  ├─ Desktop:   ${localUrl}`);
if (opts.lan) {
  const ips = getLanAddresses();
  if (ips.length) {
    console.log(`  ├─ Mobile:    http://${ips[0]}:${instance.port}/?token=${instance.token}`);
  }
  console.log(`  ├─ Token:     ${instance.token}`);
} else {
  console.log(`  ├─ Mobile:    Re-run with --lan to enable phone QR pairing`);
}
console.log(`  └─ Workspace: ${opts.workspace}\n`);

if (opts.open) {
  const opener = process.platform === 'darwin' ? 'open' : (process.platform === 'win32' ? 'cmd' : 'xdg-open');
  const args = process.platform === 'win32' ? ['/c', 'start', localUrl] : [localUrl];
  execFile(opener, args, () => {});
}

process.on('SIGINT', async () => {
  await instance.close();
  process.exit(0);
});
process.on('SIGTERM', async () => {
  await instance.close();
  process.exit(0);
});
