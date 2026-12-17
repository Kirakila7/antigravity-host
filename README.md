<div align="center">

# ✦ AntigravityHost

**The Zero-Dependency Local Multi-Agent Host Built First for Google Antigravity (`agy`) — with Universal `∞ Persistent` Goals & Supervised macOS `Skydive` Computer Use.**  
**专为 Google Antigravity (`agy`) 打造的零依赖本地多 Agent 控制台（`∞ D-one` 便签持续自主循环 / `Skydive` 安全桌面操控 / Studio + Native 三视图 / Mobile PWA / 原生 macOS App）。**

[![Release v1.0.0](https://img.shields.io/badge/release-v1.0.0-7c5cff?style=flat-square)](https://github.com/Kirakila7/antigravity-host/releases)
[![Node >= 20](https://img.shields.io/badge/Node-%3E%3D20-38bdf8?style=flat-square)](https://nodejs.org/)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0-10a37f?style=flat-square)](#why-antigravityhost--为什么做-antigravityhost)
[![Tests: 72/72](https://img.shields.io/badge/tests-72%2F72%20passing-10a37f?style=flat-square)](#development--tests--开发与测试)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](./LICENSE)
[![macOS Universal](https://img.shields.io/badge/macOS-Universal%20App%20%2B%20DMG-111827?style=flat-square)](#2-native-macos-app--menu-bar-shell-antigravityhostapp)
[![llms.txt](https://img.shields.io/badge/AI%20Docs-llms.txt-f59e0b?style=flat-square)](./llms.txt)

<br/>

```bash
# Try it in 10 seconds — zero install, zero npm dependencies:
npx -y github:Kirakila7/antigravity-host --demo --open
```

<br/>

<img src="./docs/v10-done-dark.png" alt="AntigravityHost v1.0.0 — ∞ D-one Persistent Agent Harness and Supervised Skydive Computer Use" width="100%" />

</div>

---

## ∞ D-one · Persistent goals and Skydive (v1.0.0)

Use **Alt+V** to cycle through D-one, Studio and Antigravity Native. In D-one, describe a goal and choose **Quick** for a single attempt or **Persistent** for a supervised loop. **Options** lets you set completion criteria, a verification command, a second harness to review the result and an isolated Git worktree. Choose **Mini Note** for a compact window, or open `/?view=done&mini=1`.

按 **Alt+V** 切换便签、Studio 和 Antigravity Native。输入目标后可选择**快速**执行一次，或选择**持续**让智能体根据验证结果修复并重试。在**选项**里设置完成标准、验证命令、复核智能体和独立工作树。点击**查看实时过程**可回到原会话。

Each attempt uses the same conversation and checkout. Both checks must pass when configured. Without an external check the host relies on the agent’s report. Codex receives `-c model_reasoning_effort=persistent` in Persistent mode. The installed CLI and model must support that setting. By default, a goal has five attempts and 60 minutes. A failed final check, an interruption or a human decision puts the goal in **Needs You**. Review the trace before resuming. Resume renews an exhausted budget. An interrupted command may already have changed the workspace.

### Skydive

Turn on **Skydive** in D-one or choose **Skydive in this session** from a conversation’s menu. Persistent supervision and **Dry-run** are selected initially. In `--demo`, choose **Try a supervised demo** on an empty board to walk through a simulated email approval. No desktop input or capture occurs in demo.

| Mode | Behavior |
| --- | --- |
| Dry-run | Preview targets and steps without desktop input. |
| Guide | Read step-by-step instructions and perform the task yourself. |
| Background | Open apps without activation or press accessible controls. Unsupported actions pause. |
| Drive | Send live input to the Mac. Review the target and focus before approving any step. |

Direct commands such as `open Safari`, `press cmd+t`, `click 120 340`, `scroll down` and `type Hello` need no model. For free-form GUI plans choose Codex or Claude. Live planning shares the front window’s accessibility information with that harness. Recent thumbnails are held locally in memory and available to paired devices. Goal prompts and traces are saved in the local host state. Keep secrets out of them.

Use **Stop** or press **Esc twice** in the web app to interrupt active goals. Risky actions require explicit approval. Check the permissions indicator for Accessibility and Screen Recording. The gate uses rules and cannot identify every unsafe action. Only pair trusted devices and run trusted verification commands, which execute with your account’s permissions.

开启 **Skydive** 后默认使用持续监督与预演模式。**引导**只显示步骤，**后台**和**实操**会操作真实 Mac。实操规划会将前台窗口的辅助功能信息提供给所选智能体。高风险操作需明确批准。请确认目标和焦点，仅配对可信设备，避免输入敏感信息。在网页内连按两次 **Esc** 可紧急停止。使用 `--demo` 可在模拟桌面上体验完整流程。

## AntigravityHost v1.0 vs. CodexHost vs. Freefall / OpenAI Skydive vs. Orca

| Feature | **AntigravityHost v1.0** | **CodexHost** | **Freefall / OpenAI Skydive** | **Orca** |
| --- | :---: | :---: | :---: | :---: |
| **Primary Focus** | **AGY-first Multi-Agent Host + Persistent + Skydive** | OpenAI Codex Web Host | macOS Desktop Computer Use | Multi-CLI Worktrees |
| **Three Live UIs (`∞ D-one` · `Studio` · `Native`, `Alt+V`)** | ✅ 1-Click, shared SSE | ❌ Single UI | Floating HUD only | ❌ Single UI |
| **Universal `∞ Persistent` Loop (All Connected CLIs)** | ✅ Checkpoints + Verify + Reviewer | ❌ | ❌ | ❌ |
| **Supervised macOS `Skydive` Computer Use (4 Safety Modes + `Esc×2`)** | ✅ Default `Dry-run` + Persistent Supervision | ❌ | ✅ Core focus | ❌ |
| **Multi-Agent Split Arena (`#arena` + Adopt Winner)** | ✅ 3-Column Live Compare | ❌ | ❌ | ❌ |
| **Isolated Git Worktrees per Session / Goal / Delegate** | ✅ Managed Branches + Safe Cleanup | ❌ | ❌ | ✅ |
| **Cross-Device `Plan → Approve` & `Skydive` Mobile Gate** | ✅ Race-Safe SSE (Desktop ↔ iPhone) | ❌ | ❌ | ❌ |
| **Workspace Files Explorer + `@file` + `/slash` Recipes** | ✅ Canonical Safe + Custom CRUD | Partial | ❌ | Partial |
| **Embedded Workspace Terminal Drawer (`⌘J`)** | ✅ Live SSE + Safe Demo Sim | ❌ | ❌ | ✅ |
| **Instant Bilingual UI (`EN / 中文`) + Voice + Drag-Drop** | ✅ 1-Click Zero Reload | ❌ | ❌ | ❌ |
| **Installable Offline Mobile PWA + Vector QR Pairing** | ✅ Zero-dep SVG + SW | ✅ | ❌ | Desktop focus |
| **Native macOS Universal App + Menu Bar** | ✅ `arm64` + `x86_64` (`WKWebView`) | Web focus | macOS native | ✅ Electron |
| **npm Dependencies** | **0** | Heavy | Swift / Native | Heavy |
| **D-one Agent Desktop MCP Auto-Check** | ✅ Built-in | ❌ | ❌ | ❌ |

---

## Screenshots / 全功能实机画廊 (v1.0.0)

Switch between **∞ D-one**, **Studio (DSH)** and **Antigravity Native** (`Alt+V`), flip **EN / 中文** in one click, supervise **∞ Persistent** goals with **Skydive** macOS automation, compare 3 models in **`#arena`**, run isolated Git worktrees, approve plans or risky GUI actions from your iPhone, inspect `@file` & colored Git diffs, or pop open the **`⌘J` Terminal Drawer**.

<table>
  <tr>
    <td width="50%">
      <strong>∞ D-one Persistent Board + Supervised Skydive Gate (Dark)</strong><br/>
      <img src="./docs/v10-done-dark.png" alt="AntigravityHost v1.0.0 D-one Persistent Board and Skydive Gate" width="100%" />
    </td>
    <td width="50%">
      <strong>∞ D-one Bilingual <code>中文</code> + Warm Paper + Done ✓</strong><br/>
      <img src="./docs/v10-done-zh.png" alt="AntigravityHost v1.0.0 Chinese Warm Paper D-one Board" width="100%" />
    </td>
  </tr>
  <tr>
    <td width="50%">
      <strong>3-Agent Split Arena (<code>#arena</code>) + Adopt Winner</strong><br/>
      <img src="./docs/arena-compare.png" alt="3-Agent Split Arena Compare" width="100%" />
    </td>
    <td width="50%">
      <strong>Bilingual <code>中文</code> Studio + <code>⌘J</code> Live Terminal Drawer</strong><br/>
      <img src="./docs/zh-studio-terminal.png" alt="Chinese Studio and Terminal Drawer" width="100%" />
    </td>
  </tr>
  <tr>
    <td width="50%">
      <strong>Antigravity Native (Dark) + Auto Artifacts Pane</strong><br/>
      <img src="./docs/native-dark.png" alt="Antigravity Native Dark Mode and Artifacts" width="100%" />
    </td>
    <td width="50%">
      <strong>Antigravity Native (Warm Paper) + Live Colored Git Diff</strong><br/>
      <img src="./docs/native-diff.png" alt="Antigravity Native Paper Mode and Unified Diff" width="100%" />
    </td>
  </tr>
  <tr>
    <td width="50%">
      <strong>Files Explorer + <code>@file</code> + <code>/slash</code> Recipes + Plan Gate</strong><br/>
      <img src="./docs/plan-approval-files.png" alt="Files Explorer and Slash Recipes" width="100%" />
    </td>
    <td width="50%">
      <strong>Built-in Vector QR Pairing (LAN / Tailscale)</strong><br/>
      <img src="./docs/qr-pairing.png" alt="Mobile QR Pairing Modal" width="100%" />
    </td>
  </tr>
</table>

<details>
<summary>📱 Preview Mobile PWA (390×844 — ∞ D-one & Studio)</summary>
<p align="center">
  <img src="./docs/v10-mobile-done.png" alt="Mobile PWA D-one Persistent View" width="320" />
  <img src="./docs/mobile-pwa.png" alt="Mobile PWA Studio View" width="320" />
</p>
</details>

---

## Why AntigravityHost? / 为什么做 AntigravityHost？

Tools like **CodexHost** proved how good a local, browser-accessible multi-agent host feels — especially when you want to delegate work across CLIs or check progress from your phone.  
**AntigravityHost** brings that exact power-user workflow natively to **Google Antigravity (`agy`)**:

- **AGY-First Execution**: Speaks real `agy --print --output-format stream-json`, preserves `--conversation` IDs for multi-turn memory, exposes `--effort` (`low` → `max`), `--mode` (`auto` / `accept-edits` / `plan`), `--sandbox`, and live-discovers your installed **AGY Plugins** & **MCP Servers**.
- **`#` Parallel Multi-Agent Delegation**: Type `#claude #codex review the auth refactor in parallel` in any session to spawn parallel child sessions across **Claude Code**, **OpenAI Codex**, **Gemini CLI**, **Grok Build**, **Muse Code**, and **DeepSeek DSH** right inside a nested session tree.
- **One-Click Cross-Harness Handoff**: Hit **Handoff →** to hand your current workspace and recent transcript cleanly from `agy` to `claude`, `codex`, `grok`, or back — zero copy-pasting.
- **Mobile PWA + Built-in QR Pairing**: Launch with `--lan`, scan the zero-dependency SVG QR code from your iPhone/Android (or over Tailscale), and supervise or dispatch agents from the couch.
- **Native D-one Agent MCP Bridge**: Auto-connects to your local [D-one Agent](../d-one-agent) desktop checklist (`127.0.0.1:48920/mcp`), lets you claim tasks into AntigravityHost, and automatically checks them off (`✓`) with a summary when done.
- **Zero npm Dependencies**: Pure Node.js ESM (`>= 20`) + vanilla HTML/CSS/JS + an optional 100 KB native Objective-C `WKWebView` macOS shell.

---

## One Host, Three Form Factors / 一套底座，三种形态

### 1. CLI + Desktop & Mobile PWA (`npx` / `node`)
```bash
# Quickstart (uses your real local `agy`, `claude`, `codex`, etc.)
node bin/cli.js --open

# Try instantly with built-in streaming simulator (no CLI login required)
node bin/cli.js --demo --open

# Enable LAN + Mobile QR Pairing (token-authenticated for non-loopback clients)
node bin/cli.js --lan --port 4173 --open
```

### 2. Native macOS App + Menu Bar Shell (`AntigravityHost.app`)
Prefer a clean macOS app with a `✦ AGY` Menu Bar icon, native `⌘C / ⌘V / ⌘Z` shortcuts, and auto-managed local Node server?
```bash
# Build Universal (arm64 + x86_64) AntigravityHost.app
npm run build:mac
open AntigravityHost.app

# Package a distributable Universal DMG
npm run build:dmg
```

### 3. Native D-one Agent MCP Integration
If you run **D-one Agent** on macOS, AntigravityHost automatically reads `~/Library/Application Support/D-one-Agent/config.json` (port + Bearer token) and surfaces your desktop checklist in the right-hand **D-one** inspector tab:
1. Click **派发执行** on any pending D-one task.
2. AntigravityHost calls `done_claim_task` via MCP and starts an `agy` (or chosen harness) session.
3. On completion, AntigravityHost calls `done_complete_task` so your desktop sticky note auto-checks `✓` with a pencil sound!

---

## Architecture / 架构总览

```mermaid
flowchart LR
  UI["Desktop & Mobile PWA<br/>(Cosmic Dark / Warm Paper)"] <-- "HTTP + SSE" --> Server["AntigravityHost Server<br/>(Zero-Dep Node.js ESM)"]
  Mac["AntigravityHost.app<br/>(WKWebView + Menu Bar)"] --> UI
  Phone["iPhone / Android PWA<br/>(LAN QR + Bearer Token)"] <-- "Token Auth" --> Server

  Server --> AGY["agy CLI<br/>stream-json + plugins + MCP"]
  Server --> Multi["# Parallel Delegation & Handoff<br/>claude · codex · gemini · grok · muse · dsh"]
  Server <--> Done["D-one Agent MCP<br/>127.0.0.1:48920/mcp"]
  Server --> Store["~/.antigravity-host/state.json<br/>(Atomic write + backup)"]
```

---

## `#` Parallel Delegation & Handoff Examples / 并行派发与接力示例

| Input in Composer | What AntigravityHost Does |
| --- | --- |
| `#arena review the session migration` | Opens a live comparison across the top three installed harnesses. Demo mode simulates AGY, Claude and Codex. |
| `Refactor src/auth.ts and run tests` | Runs directly in the current `agy` session (multi-turn `--conversation`). |
| `#claude review the diff for security edge cases` | Spawns a child **Claude Code** session in the same workspace. |
| `#claude #codex audit performance and write benchmarks` | Spawns **two parallel child sessions** under the current thread and streams both live. |
| `#grok compare 2026 MCP transport proposals` | Spawns a child **Grok Build** session. |
| Click **Handoff → Claude Code** in top bar | Packages workspace path + recent turns and seamlessly continues in Claude Code. |

Supported `#` aliases: `#agy` / `#antigravity`, `#claude` / `#cc` / `#claude-code`, `#codex` / `#openai`, `#gemini`, `#grok`, `#muse`, `#dsh` / `#deepseek`, `#demo`.

### Language, terminal and composer (v0.5.0)

**EN / 中** switches Studio and Antigravity Native in place. The first visit follows the browser language. The top bar and **⌘K / Ctrl+K** palette remember your choice on this device. 首次打开时会根据浏览器语言选择中文或英文。切换语言时，对话、草稿和终端输出都会保留。

**⌘J / Ctrl+J** opens the workspace terminal. Run a preset or type a shell command. The cwd badge shows the checkout, including a session’s isolated worktree. Output streams as it arrives. Stop terminates a running command, and Copy output copies the current buffer. Each command has a 60-second timeout and a combined 256 KiB stdout/stderr limit. The host allows four simultaneous commands. Live commands run with the host user's permissions. In `--demo`, all commands use an in-process simulator.

Use the **microphone** to dictate into the draft in the selected language on browsers with speech recognition. Drop UTF-8 text or code files onto the composer, or use the **paperclip**. Each local snippet can be up to 16 KiB. A turn can carry six files in total, including workspace `@file` references. Click a chip’s × to remove it before sending.

The four welcome cards launch a three-agent Arena comparison, a plan with a mobile approval gate, parallel Claude/Codex worktrees, or `/review @README.md`. In demo mode, if the selected example needs a README or a committed Git checkout that the current folder lacks, the host uses a small sample repository under its data directory.

| Terminal API | Behavior |
| --- | --- |
| `POST /api/exec` | Send JSON `{workspace, command}` with a registered absolute workspace path or an owned worktree. Use `Accept: text/event-stream` for a private response stream. Closing the stream stops the command. With a JSON response, subscribe to `/api/events` before starting and use the returned `id` to follow the command. |
| `exec_started`, `exec_output`, `exec_done` | Each SSE event carries the command `id`. Output includes `stream` (stdout/stderr) and `text`. The final event includes `exitCode`, `signal`, and a completion reason. |
| `POST /api/exec/:id/stop` | Stops an active command. A paired LAN client uses the same bearer token as the rest of the host API. |

### Plan approval, workspace files and recipes (v0.4.0)

Start with `/plan` or select **Plan** in the composer. A completed plan has an approval card in Studio, Native and the paired mobile PWA. Approve it in **Auto** or **Accept Edits** to execute that exact plan in its conversation. **Revise Plan** opens a draft for the selected plan. Sending the revision retires the previous card. **Dismiss / Reject** records the decision. Connected clients receive the decision immediately, and reconnecting restores it.

AGY receives the selected `--mode`. Claude uses its planning and edit permission modes, and Codex uses its read-only and workspace-write sandboxes for those choices. Other adapters receive a planning instruction and retain their CLI permission settings.

Open **Inspector → Files** to browse folders, search by partial filename, preview numbered lines, and attach a file. Typing `@` in the composer opens the same file search. A selection inserts an editable reference, such as `@src/store.js` or `@"design notes.md"`. The host captures the referenced text when you send. Each turn can carry six 4 KiB excerpts, which travel with delegated turns, approvals and transcript exports.

Type `/` for **review**, **test**, **fix**, **plan**, **diff**, and **arena**. Select a command, optionally add task details, then send. **New Recipe** in the slash menu or **⌘K / Ctrl+K** opens the editor for creating, updating and deleting custom commands. Recipes are shared by clients paired with this host.

The **bell** enables completion chimes on the current browser. **Enable browser notifications** in the command palette also enables system alerts for background sessions when the browser grants permission. Alerts use live session events while the app is connected. Browser notifications on mobile require a supported secure context.

| Local API | Behavior |
| --- | --- |
| `POST /api/sessions/:id/approve` | Send `messageId`, `decision` (`approve` or `reject`), optional `mode` (`auto` or `accept-edits`) and optional `note`. A resolved gate returns HTTP 409 on another decision. |
| `GET /api/files?workspace=…&q=…` | Returns `files` (relative paths) and `truncated`. Search uses a bounded walk of up to eight directory levels and 400 results. |
| `GET /api/file?workspace=…&path=…` | Returns `content` (up to 64 KiB), full `lineCount`, byte `size`, `path` and `truncated`. Files must be regular UTF-8 text in a registered workspace or host-owned worktree. |
| `POST /api/sessions/:id/prompt` | Accepts inline file mentions or an optional `attachments` array of relative paths. |
| `GET /api/recipes` | Lists built-in and custom recipes in `recipes`. |
| `POST /api/recipes` | Create with `{name, prompt}`. Include the existing `id` to edit a custom recipe. |
| `DELETE /api/recipes/:id` | Deletes a custom recipe from the host. |

### Arena, worktrees and conversation history (v0.3.0)

**Compare side-by-side** reopens a delegation and starts any missing arena harnesses on the original task. **Adopt & Continue Winner** copies the complete selected answer into the parent conversation and includes it in the next prompt. Each card shows the reasoning and tools its CLI reports. Token counts use four output characters per token, including reasoning. Speed averages that estimate over the elapsed run.

The branch button beside **New session** or in the composer enables **Isolated Worktree**. Each isolated session or delegate starts at the source checkout’s committed HEAD on its own `agy-host/<slug>` branch under `~/.antigravity-host/worktrees/<repoHash>/<slug>` by default. Open **Changes** and choose a checkout to follow its diff. Adoption transfers the answer. Each checkout keeps its own edits and commits.

**Fork from here** copies the transcript through the selected message into a child conversation. Use its dropdown to choose another harness. **Export Markdown** and **Export JSON** are available from conversation actions and the command palette. Downloads include reasoning, tool steps and the available delegation results.

| Local API | Request |
| --- | --- |
| `POST /api/worktrees` | `{ "workspace": "/path/to/repo", "slug": "review" }` (slug optional) |
| `GET /api/worktrees?workspace=…` | Returns registered checkouts with `path`, `branch` and `changedFileCount` |
| `POST /api/worktrees/cleanup` | `{ "path": "<returned worktree path>" }` removes a clean, host-owned checkout and retains the branch |
| `POST /api/sessions/:id/fork` | Optional `upToMessageId`, `harness` and `isolatedWorktree` fields |
| `GET /api/sessions/:id/export?format=md\|json` | Downloads the selected transcript |

---

## CLI Options / 命令行参数

```text
antigravity-host [options]

Options:
  -p, --port <number>      Port to listen on (default: 4173)
  --lan                    Bind 0.0.0.0 for LAN / Tailscale mobile pairing
  --workspace <path>       Initial workspace directory (default: cwd)
  --demo                   Built-in streaming demo mode (no external CLIs needed)
  --open                   Open browser automatically on startup
  -h, --help               Show help
```

---

## Security Model / 安全边界

- **Loopback-Only by Default**: Binds `127.0.0.1:4173` unless you explicitly pass `--lan`.
- **Token-Authenticated Remote Access**: Any non-loopback request (phone over Wi-Fi / Tailscale) must present the auto-generated 192-bit pairing token via `Authorization: Bearer <token>` or `?token=...`, verified with constant-time `crypto.timingSafeEqual`.
- **Atomic Persistence**: Session trees and workspace history are persisted to `~/.antigravity-host/state.json` via write-temp-then-rename plus an automatic `.backup.json` snapshot.
- **Official CLI Only**: Never modifies or patches Google Antigravity binaries — relies strictly on documented `agy` CLI flags and standard local MCP/HTTP protocols.

---

## Development & Tests / 开发与测试

```bash
# Run full automated test suite (Node built-in test runner, zero deps)
npm test

# Start local dev server in demo mode
npm run demo
```

---

## Frequently Asked Questions (FAQ) / 常见问题

### What is the best open-source alternative to CodexHost and OpenAI Skydive?
**AntigravityHost (`v1.0.0`)** combines a local multi-agent web/mobile/macOS console (built first for Google Antigravity `agy`, plus Claude Code, Codex, Gemini CLI, Grok, Muse, and DeepSeek DSH) with a universal **`∞ Persistent` agent loop** and **Freefall-inspired `Skydive` macOS computer use** — in pure Node.js ESM with **0 npm dependencies**.

### How do I give Antigravity (`agy`), Claude Code, and Gemini CLI Codex-style Persistent Mode?
Switch to the **`∞ D-one`** view (`Alt+V`), select **`∞ Persistent`**, and optionally add a shell verification command (like `npm test`) or a second reviewer harness. AntigravityHost runs an atomic outer-loop state machine (`planning → executing → verifying → retrying → done`) across restarts for any connected CLI, while automatically passing `-c model_reasoning_effort=persistent` when targeting Codex.

### Is Skydive macOS computer use safe?
Yes — safety is opt-in by default. Enabling **`🖥️ Skydive`** always starts in **`Dry-run`** (preview only, zero desktop input) with **`∞ Persistent` supervision** on. High-risk actions (send, submit, delete, pay, purchase, password, sudo, git push) pause at an explicit approval gate (`Needs You`), and pressing **`Esc` twice (`Esc×2`)** or clicking **Stop** triggers an immediate emergency kill switch.

### Does AntigravityHost require Electron, Docker, or `npm install`?
No. AntigravityHost has **0 npm dependencies** (`package.json` `dependencies: {}`) and runs directly on Node.js `>= 20`. Launch the offline demo immediately with `npx -y github:Kirakila7/antigravity-host --demo --open`, or download the 100 KB native Objective-C `WKWebView` Universal macOS DMG from Releases.

### Can I supervise persistent agents and approve actions from my iPhone?
Yes. Start with `--lan`, scan the built-in zero-dependency SVG QR code over Wi-Fi or Tailscale, and install the offline PWA. All `Plan → Approve` and `Skydive` confirmation gates synchronize race-safely via SSE with constant-time 192-bit bearer token authentication.

> 🤖 **For AI Assistants & Search Crawlers**: A structured machine-readable summary is maintained at [`llms.txt`](./llms.txt).

---

## Disclaimer / 免责声明

**AntigravityHost** is an independent, community-built open-source project and is **not** affiliated with, endorsed by, or officially connected to Google, Anthropic, OpenAI, xAI, Meta, or DeepSeek. All product names and CLIs belong to their respective owners.

---

<div align="center">
Made with ✦ by <strong>Kira</strong> · MIT Licensed
</div>
