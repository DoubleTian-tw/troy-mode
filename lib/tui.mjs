import readline from 'node:readline';

// 極簡終端機互動層（零相依）：整頁重繪、鍵盤佇列、CJK 寬度計算。
// 只在 stdin / stdout 都是 TTY 時由呼叫端啟用；測試時可注入假的串流。

const ANSI_PATTERN = /\x1b\[[0-9;?]*[A-Za-z]/y;

export function charWidth(codePoint) {
  if (codePoint < 32 || (codePoint >= 0x7f && codePoint < 0xa0)) return 0;
  if (codePoint >= 0x300 && codePoint <= 0x36f) return 0;
  if (codePoint === 0x200b || codePoint === 0xfe0f) return 0;
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** 在不超過 maxWidth 欄的前提下截斷字串（保留 ANSI 樣式碼，截斷時補上「…」）。 */
export function truncate(text, maxWidth) {
  let width = 0;
  let out = '';
  let index = 0;
  let sawStyle = false;
  while (index < text.length) {
    ANSI_PATTERN.lastIndex = index;
    const ansi = ANSI_PATTERN.exec(text);
    if (ansi) {
      out += ansi[0];
      sawStyle = true;
      index += ansi[0].length;
      continue;
    }
    const codePoint = text.codePointAt(index);
    const char = String.fromCodePoint(codePoint);
    const w = charWidth(codePoint);
    if (width + w > maxWidth) {
      return `${out}…${sawStyle ? '\x1b[0m' : ''}`;
    }
    out += char;
    width += w;
    index += char.length;
  }
  return out;
}

export function displayWidth(text) {
  let width = 0;
  let index = 0;
  while (index < text.length) {
    ANSI_PATTERN.lastIndex = index;
    const ansi = ANSI_PATTERN.exec(text);
    if (ansi) {
      index += ansi[0].length;
      continue;
    }
    const codePoint = text.codePointAt(index);
    width += charWidth(codePoint);
    index += String.fromCodePoint(codePoint).length;
  }
  return width;
}

/** 把 readline 的 keypress 事件正規化成少數幾個動作名稱。 */
export function normalizeKey(str, key = {}) {
  if (key.ctrl && (key.name === 'c' || key.name === 'd')) return 'cancel';
  switch (key.name) {
    case 'up':
      return 'up';
    case 'down':
      return 'down';
    case 'left':
    case 'backspace':
      return 'back';
    case 'right':
      return null;
    case 'space':
      return 'space';
    case 'return':
    case 'enter':
      return 'enter';
    case 'escape':
      return 'cancel';
    case 'pageup':
      return 'pageup';
    case 'pagedown':
      return 'pagedown';
    case 'home':
      return 'home';
    case 'end':
      return 'end';
    default:
      break;
  }
  if (key.ctrl || key.meta) return null;
  if (str === ' ') return 'space';
  if (str === 'k') return 'up';
  if (str === 'j') return 'down';
  if (str === 'a') return 'all';
  if (str === 'b') return 'back';
  if (str === 'q') return 'cancel';
  return null;
}

export function createSession({ input, output, env = process.env }) {
  const queue = [];
  let waiter = null;
  let active = false;
  let wasRaw = false;

  const useColor = Boolean(output.isTTY) && !env.NO_COLOR && env.TERM !== 'dumb';
  const wrap = (code) => (text) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);
  const style = { bold: wrap('1'), dim: wrap('2'), green: wrap('32'), yellow: wrap('33'), cyan: wrap('36') };

  function push(key) {
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      resolve(key);
    } else {
      queue.push(key);
    }
  }

  const onKeypress = (str, key) => {
    const action = normalizeKey(str, key);
    if (action) push(action);
  };
  const onResize = () => push('resize');
  const restoreOnExit = () => stop();
  const onTerminate = (signal) => () => {
    stop();
    process.exit(signal === 'SIGHUP' ? 129 : 143);
  };
  const onSigterm = onTerminate('SIGTERM');
  const onSighup = onTerminate('SIGHUP');

  function size() {
    return { cols: Math.max(40, output.columns || 80), rows: Math.max(12, output.rows || 24) };
  }

  function start() {
    if (active) return;
    active = true;
    readline.emitKeypressEvents(input);
    wasRaw = Boolean(input.isRaw);
    if (typeof input.setRawMode === 'function') input.setRawMode(true);
    input.on('keypress', onKeypress);
    input.resume();
    output.on?.('resize', onResize);
    process.on('exit', restoreOnExit);
    process.on('SIGTERM', onSigterm);
    process.on('SIGHUP', onSighup);
    output.write('\x1b[?1049h\x1b[?25l');
  }

  function stop() {
    if (!active) return;
    active = false;
    output.write('\x1b[?25h\x1b[?1049l');
    input.removeListener('keypress', onKeypress);
    output.removeListener?.('resize', onResize);
    process.removeListener('exit', restoreOnExit);
    process.removeListener('SIGTERM', onSigterm);
    process.removeListener('SIGHUP', onSighup);
    if (typeof input.setRawMode === 'function') input.setRawMode(wasRaw);
    input.pause();
  }

  function render(lines) {
    const { cols, rows } = size();
    let visible = lines;
    if (visible.length > rows) {
      visible = [...visible.slice(0, rows - 1), visible[visible.length - 1]];
    }
    const body = visible.map((line) => truncate(line, cols - 1)).join('\r\n');
    output.write(`\x1b[H\x1b[2J${body}`);
  }

  function nextKey() {
    if (queue.length > 0) return Promise.resolve(queue.shift());
    return new Promise((resolve) => {
      waiter = resolve;
    });
  }

  return { start, stop, render, nextKey, size, style };
}
