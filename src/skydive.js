import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const execute = promisify(execFile);
export const safetyModes = ['dry-run', 'guide', 'background', 'drive'];
const risky = /\b(?:send(?:ing)?|submit(?:ting)?|delet(?:e|ing)|purchas(?:e|ing)|buy|pay(?:ment|ing)?|passwords?|passcode|sudo|git\s+push)\b|发送|提交|删除|购买|支付|付款|密码|推送/iu;
const actions = ['open_app', 'click', 'double_click', 'type', 'press', 'scroll', 'wait', 'screenshot', 'ax_tree'];
const keyCodes = { enter: 36, return: 36, tab: 48, space: 49, delete: 51, escape: 53, esc: 53, left: 123, right: 124, down: 125, up: 126, a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17, o: 31, u: 32, i: 34, p: 35, l: 37, j: 38, k: 40, n: 45, m: 46, 1: 18, 2: 19, 3: 20, 4: 21, 6: 22, 5: 23, 9: 25, 7: 26, 8: 28, 0: 29 };
const flags = { cmd: 1 << 20, shift: 1 << 17, alt: 1 << 19, option: 1 << 19, ctrl: 1 << 18, control: 1 << 18 };

export function parseSkydiveCommand(input) {
  const command = String(input).trim();
  let match = /^open\s+(.+)$/i.exec(command);
  if (match && !/\b(?:and|then)\b|[,;]/i.test(match[1])) return { type: 'open_app', app: match[1] };
  match = /^(double[ _-]?)?click\s+(\d+)[ ,]+(\d+)$/i.exec(command);
  if (match) return { type: match[1] ? 'double_click' : 'click', x: Number(match[2]), y: Number(match[3]) };
  match = /^type\s+([\s\S]+)$/i.exec(command);
  if (match) return { type: 'type', text: match[1] };
  match = /^press\s+([a-z0-9+]+)$/i.exec(command);
  if (match) return { type: 'press', key: match[1].toLowerCase() };
  match = /^scroll\s+(up|down)(?:\s+(\d+))?$/i.exec(command);
  if (match) return { type: 'scroll', direction: match[1].toLowerCase(), amount: Number(match[2] || 3) };
  match = /^wait\s+(\d+)(?:ms)?$/i.exec(command);
  if (match) return { type: 'wait', ms: Number(match[1]) };
  return /^(screenshot|ax_tree)$/i.test(command) ? { type: command.toLowerCase() } : null;
}

export function normalizeAction(input) {
  const action = typeof input === 'string' ? parseSkydiveCommand(input) : input;
  const invalid = () => { throw Object.assign(new Error('Invalid Skydive action.'), { status: 400 }); };
  if (!actions.includes(action?.type)) invalid();
  const { type, app, text, key, x, y, direction, amount = 3, ms = 500 } = action;
  const valid = (value, limit) => Number.isInteger(value) && value >= 0 && value <= limit;
  const description = [action.description, action.label, action.target].filter(Boolean).join(' ');
  if (description.length > 512) invalid();
  const result = { type, description };
  if (type === 'open_app') {
    if (typeof app !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,99}$/u.test(app)) invalid();
    result.app = app;
  } else if (type.endsWith('click')) {
    if (!valid(x, 32767) || !valid(y, 32767)) invalid();
    Object.assign(result, { x, y });
  } else if (type === 'press') {
    if (typeof key !== 'string' || key.length > 64) invalid();
    const keys = key.toLowerCase().split('+');
    if (!Object.hasOwn(keyCodes, keys.pop()) || !keys.every(part => Object.hasOwn(flags, part))) invalid();
    result.key = key.toLowerCase();
  } else if (type === 'scroll') {
    if (!['up', 'down'].includes(direction) || !valid(amount, 100) || !amount) invalid();
    Object.assign(result, { direction, amount });
  } else if (type === 'wait') {
    if (!valid(ms, 10000)) invalid();
    result.ms = ms;
  } else if (type === 'type') {
    if (typeof text !== 'string' || !text || text.length > 4096 || text.includes('\0')) invalid();
    result.text = text;
  }
  return result;
}

export function requiresApproval(action, intent = '', mode = 'dry-run') {
  if (['wait', 'screenshot', 'ax_tree'].includes(action.type)) return false;
  const context = [intent, action.description, action.app, action.text, action.key].join(' ').normalize('NFKC').replace(/[_-]/g, ' ');
  return risky.test(context) ||
    /(?:^|\+)(enter|return|delete)$|^cmd\+(?:q|w|v)$/i.test(action.key || '') ||
    /[\r\n]/.test(action.text || '') || (['drive', 'background'].includes(mode) && action.type.endsWith('click'));
}

export function describeAction(action) {
  return [action.type, action.app, action.key, action.direction, action.ms, action.x, action.y,
    action.text && `(${action.text.length} characters)`, action.description].filter(value => value != null && value !== '').join(' ');
}

function guide(action) {
  const steps = {
    open_app: 'Open Spotlight, enter ' + action.app + ' and press Return.',
    click: 'Click once at ' + action.x + ' ' + action.y + '.',
    double_click: 'Double-click at ' + action.x + ' ' + action.y + '.',
    type: 'Focus the target field and type ' + action.text,
    press: 'Press ' + action.key + ' together.',
    scroll: 'Scroll ' + action.direction + ' by ' + action.amount + ' lines.',
    wait: 'Wait ' + action.ms + ' ms.',
    screenshot: 'Use Shift + Command + 3 to capture the screen.',
    ax_tree: 'Inspect the front window with Accessibility Inspector.',
  };
  return steps[action.type];
}

const jxa = `ObjC.import('ApplicationServices');
function run(argv) {
  const action = JSON.parse(argv[0]);
  if (action.type === 'doctor') {
    if (!$.CGPreflightScreenCaptureAccess) ObjC.bindFunction('CGPreflightScreenCaptureAccess', ['bool', []]);
    return JSON.stringify({accessibility: Boolean($.AXIsProcessTrusted()), screenRecording: Boolean($.CGPreflightScreenCaptureAccess())});
  }
  if (!$.AXIsProcessTrusted()) throw Error('Enable Accessibility in System Settings.');
  if (action.type === 'ax_tree') {
    const app = Application('System Events').applicationProcesses.whose({frontmost:true})[0];
    const elements = [];
    function inspect(parent, depth) {
      for (const element of parent.uiElements()) {
        if (elements.length >= 80) break;
        try {
          elements.push([element.role(),element.name(),element.position(),element.size()]);
          if (depth && element.role() !== 'AXSecureTextField') inspect(element, depth-1);
        } catch {}
      }
    }
    if (app.windows.length) inspect(app.windows[0], 3);
    return JSON.stringify({app:app.name(), elements:elements});
  }
  if (action.background && action.type === 'click') {
    const target = Ref();
    const error = $.AXUIElementCopyElementAtPosition($.AXUIElementCreateSystemWide(),action.x,action.y,target);
    if (error || $.AXUIElementPerformAction(target[0],$('AXPress'))) throw Error('No background press action at this position.');
    return;
  }
  function post(event) { $.CGEventPost(0,event); }
  if (action.type === 'scroll') post($.CGEventCreateScrollWheelEvent(null,1,1,action.amount*(action.direction==='up'?1:-1)));
  if (action.type === 'click' || action.type === 'double_click') {
    const point = $.CGPointMake(action.x,action.y);
    for(let count=1;count<=(action.type==='click'?1:2);count++) {
      for(const kind of [1,2]) { const event=$.CGEventCreateMouseEvent(null,kind,point,0); $.CGEventSetIntegerValueField(event,1,count); post(event); }
    }
  }
  if (action.type === 'press' || action.type === 'type') {
    const chunks=action.type==='type'?Array.from(action.text):[''];
    for(const chunk of chunks) for(const down of [true,false]) {
      const event=$.CGEventCreateKeyboardEvent(null,action.code||0,down);
      if(chunk) $.CGEventKeyboardSetUnicodeString(event,chunk.length,chunk.split('').map(unit=>unit.charCodeAt(0)));
      else $.CGEventSetFlags(event,action.flags);
      post(event);
    }
  }
}`;

async function nativeAction(action, signal) {
  const options = { signal, timeout: 4000, maxBuffer: 65536 };
  if (action.type === 'open_app') return execute('/usr/bin/open', [...(action.background ? ['-g'] : []), '-a', action.app], options);
  if (action.type === 'press') {
    const parts = action.key.split('+');
    action.code = keyCodes[parts.pop()];
    action.flags = parts.reduce((mask, part) => mask | flags[part], 0);
  }
  try {
    const { stdout } = await execute('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxa, '--', JSON.stringify(action)], options);
    return stdout.trim();
  } catch (error) {
    signal?.throwIfAborted();
    if (action.background && action.type === 'click') throw new Error('No background press action at this position.');
    throw new Error('Check Accessibility and Automation permissions for Skydive.', { cause: error });
  }
}

export function createSkydive({ demo = false } = {}) {
  const frames = new Map();
  const settings = 'x-apple.systempreferences:com.apple.preference.security?Privacy_';
  let directory;
  async function doctor() {
    let status = { accessibility: demo, screenRecording: demo };
    if (!demo && process.platform === 'darwin') {
      try { status = JSON.parse(await nativeAction({ type: 'doctor' })); } catch {}
    }
    return { ...status, platform: process.platform, demo, ok: status.accessibility && status.screenRecording,
      links: { accessibility: settings + 'Accessibility', screenRecording: settings + 'ScreenCapture' } };
  }

  async function capture(signal, action, step) {
    const id = randomUUID();
    let frame;
    if (demo) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270"><rect width="480" height="270" fill="#b9d4cb"/><rect x="45" y="28" width="390" height="214" rx="12" fill="#fffaf0"/><g font-family="system-ui" fill="#243e39"><text x="68" y="62">●  ●  ●     Skydive · Demo</text><text x="68" y="108" font-size="22">Project summary</text><path d="M68 133h306M68 149h281M68 165h190" stroke="#a2b5ad" stroke-width="5"/><rect x="325" y="189" width="88" height="34" rx="8" fill="#27675a"/><text x="349" y="212" fill="white">Send</text></g></svg>`;
      const sent = step >= 5 || action.description === 'Send summary';
      const typed = step >= 4 || action.type === 'type';
      const caption = 'Skydive · Demo · ' + action.type;
      const preview = svg.replace('Skydive · Demo', caption)
        .replace('Project summary', sent ? 'Summary sent ✓' : typed ? 'Project summary' : 'New message')
        .replace('>Send<', sent ? '>Sent<': '>Send<')
        .replace('#a2b5ad', typed ? '#467866' : '#e4ece9');
      frame = { data: Buffer.from(preview), mime: 'image/svg+xml' };
    } else {
      directory ||= fs.mkdtempSync(path.join(os.tmpdir(), 'agh-skydive-'));
      const file = path.join(directory, `${id}.jpg`);
      try {
        const options = { signal, timeout: 5000 };
        await execute('/usr/sbin/screencapture', ['-x', '-m', '-t', 'jpg', file], options);
        await execute('/usr/bin/sips', ['-Z', '800', file], options);
        if (fs.lstatSync(file).isFile() && fs.statSync(file).size <= 1024 * 1024) frame = { data: fs.readFileSync(file), mime: 'image/jpeg' };
        else throw new Error('Invalid capture.');
      } finally { fs.rmSync(file, { force: true }); }
    }
    signal.throwIfAborted();
    frames.set(id, frame);
    if (frames.size > 32) frames.delete(frames.keys().next().value);
    return id;
  }

  async function perform(action, mode, signal, { approved = false, intent = '', step = 0 } = {}) {
    signal.throwIfAborted();
    action = normalizeAction(action);
    if (!safetyModes.includes(mode) || (!approved && requiresApproval(action, intent, mode))) throw new Error('Skydive approval required.');
    const description = describeAction(action);
    const result = { action: action.type, mode, description, simulated: demo };
    if (action.type.endsWith('click')) Object.assign(result, { x: action.x, y: action.y });
    if (mode === 'dry-run' || mode === 'guide') {
      result.preview = true;
      result.instruction = mode === 'guide' ? guide(action) : description;
    }
    if (demo) return { ...result, frameId: await capture(signal, action, step),
      observation: step >= 5 ? 'Demo · summary sent' : 'Demo · summary draft in Mail' };
    if (result.preview) return result;
    if (!['drive', 'background'].includes(mode) || process.platform !== 'darwin') throw new Error('Live Skydive requires macOS.');
    if (action.type === 'wait') await delay(action.ms, undefined, { signal });
    else if (action.type === 'screenshot') result.frameId = await capture(signal, action);
    else if (mode === 'background' && !['ax_tree', 'open_app', 'click'].includes(action.type)) throw new Error('This action needs foreground input. Choose Drive explicitly or use Guide.');
    else {
      const output = await nativeAction({ ...action, background: mode === 'background' }, signal);
      if (action.type === 'ax_tree') result.observation = output.slice(0, 8000);
    }
    return result;
  }
  return { doctor, perform, frame: id => frames.get(id), close() {
    frames.clear();
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  } };
}
