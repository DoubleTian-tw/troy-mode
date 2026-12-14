// troy-mode rules：把 rules/zh-TW.md 以「管理區塊」方式同步到各 Agent 的全域規則檔。
//
// 設計原則（資料保護優先）：
//   1. 預設只預覽，不寫入；套用需 --apply 並經明確確認。
//   2. 只動「標記完整且唯一、內容指紋吻合（未被手改）」的管理區塊；區塊外位元組原樣保留。
//   3. 既有檔案寫入前先備份，並以「同目錄暫存檔 + rename」原子寫入。
//   4. 預覽到套用之間檔案有任何變動、或任何異常，一律安全跳過並說明原因。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MARK_ID = 'troy-mode:zh-TW';
export const BEGIN_PREFIX = `<!-- ${MARK_ID} begin sha256=`;
export const END_MARKER = `<!-- ${MARK_ID} end -->`;
const BEGIN_RE = /^<!-- troy-mode:zh-TW begin sha256=([0-9a-f]{64}) -->$/;
const NOTE =
  '<!-- 此區塊由 troy-mode 管理，請勿手動修改。更新：npx troy-mode rules update；移除：npx troy-mode rules remove -->';
const HEADING_HINT = '台灣繁體中文用語規則';
const EXTRA_SOURCE_TERMS = ['好噠', '是滴'];

export const TARGET_NAMES = ['codex', 'claude', 'agy'];
const TARGET_ALIASES = { gemini: 'agy', antigravity: 'agy' };
export const COMMANDS = ['install', 'update', 'remove', 'restore', 'status'];
const WRITE_ACTIONS = new Set(['add', 'replace', 'remove', 'restore']);

const activeTemps = new Set();

export function cleanupTempFiles() {
  for (const tmp of activeTemps) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best effort
    }
  }
  activeTemps.clear();
}

export const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// ---------------------------------------------------------------------------
// 規則文字與區塊內容
// ---------------------------------------------------------------------------

export function normalizeRulesText(text) {
  return text.replace(/^﻿/, '').replace(/\r\n/g, '\n').replace(/\s+$/, '');
}

export function buildBody(rulesText) {
  return `${NOTE}\n\n${normalizeRulesText(rulesText)}`;
}

export function buildBlockText(body, eol = '\n') {
  const lines = `${BEGIN_PREFIX}${sha256(Buffer.from(body, 'utf8'))} -->\n${body}\n${END_MARKER}`;
  return eol === '\n' ? lines : lines.replace(/\n/g, eol);
}

export function parseGlossary(rulesText) {
  const src = new Set();
  const dst = new Set();
  const clean = (s) =>
    s
      .replace(/[（(][^）)]*[）)]/g, '')
      .split(/[、,，/]/)
      .map((x) => x.trim())
      .filter(Boolean);
  for (const line of rulesText.split('\n')) {
    const m = line.match(/^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*$/);
    if (!m || /^:?-+:?$/.test(m[1]) || m[1] === '不要用') continue;
    clean(m[1]).forEach((x) => src.add(x));
    clean(m[2]).forEach((x) => dst.add(x));
  }
  EXTRA_SOURCE_TERMS.forEach((x) => src.add(x));
  return { src, dst };
}

// ---------------------------------------------------------------------------
// 管理區塊定位（以位元組為單位，區塊外內容不經任何解碼／轉碼）
// ---------------------------------------------------------------------------

function scanLines(s) {
  const lines = [];
  let pos = 0;
  for (;;) {
    const nl = s.indexOf('\n', pos);
    const end = nl === -1 ? s.length : nl;
    const raw = s.slice(pos, end);
    const cr = raw.endsWith('\r');
    lines.push({ start: pos, end, hasNl: nl !== -1, cr, text: cr ? raw.slice(0, -1) : raw });
    if (nl === -1) break;
    pos = nl + 1;
  }
  return lines;
}

export function detectEol(buf) {
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0a) {
      if (i > 0 && buf[i - 1] === 0x0d) crlf += 1;
      else lf += 1;
    }
  }
  return crlf > lf ? '\r\n' : '\n';
}

export function findBlock(buf) {
  const s = buf.toString('latin1'); // 1 byte = 1 char，偏移量即位元組位置；標記皆為 ASCII
  const lines = scanLines(s);
  const begins = [];
  const ends = [];
  const weird = [];
  lines.forEach((ln, i) => {
    if (!ln.text.includes(MARK_ID)) return;
    const m = BEGIN_RE.exec(ln.text);
    if (m) begins.push({ i, hash: m[1] });
    else if (ln.text === END_MARKER) ends.push(i);
    else weird.push(i + 1);
  });
  if (!begins.length && !ends.length && !weird.length) return { kind: 'none', lines };
  if (weird.length || begins.length !== 1 || ends.length !== 1) {
    return {
      kind: 'malformed',
      reason: `標記不完整、重複或格式異常（begin ${begins.length} 個、end ${ends.length} 個、格式異常行 ${weird.join(',') || '無'}）`,
    };
  }
  const b = begins[0].i;
  const e = ends[0];
  if (e <= b) return { kind: 'malformed', reason: 'end 標記出現在 begin 標記之前' };

  const bodyStart = lines[b].end + 1;
  let bodyEnd = bodyStart;
  if (e > b + 1) {
    const last = lines[e - 1];
    bodyEnd = last.end - (last.cr ? 1 : 0);
  }
  const bodyText = buf.subarray(bodyStart, bodyEnd).toString('utf8').replace(/\r\n/g, '\n');
  const bodyHash = sha256(Buffer.from(bodyText, 'utf8'));
  const endLine = lines[e];
  return {
    kind: 'ok',
    beginLine: b + 1,
    endLine: e + 1,
    regionStart: lines[b].start,
    regionEnd: endLine.end - (endLine.cr ? 1 : 0),
    regionEndAfterEol: endLine.hasNl ? endLine.end + 1 : endLine.end,
    recordedHash: begins[0].hash,
    bodyHash,
    intact: bodyHash === begins[0].hash,
    eol: lines[b].cr ? '\r\n' : '\n',
    bodyText,
    lines,
  };
}

export function addBlock(buf, body) {
  const eol = detectEol(buf);
  const block = buildBlockText(body, eol);
  if (buf.length === 0) return Buffer.from(block + eol, 'utf8');
  const endsWithNl = buf[buf.length - 1] === 0x0a;
  return Buffer.concat([buf, Buffer.from((endsWithNl ? '' : eol) + eol + block + eol, 'utf8')]);
}

export function replaceBlock(buf, info, body) {
  const block = Buffer.from(buildBlockText(body, info.eol), 'utf8');
  return Buffer.concat([buf.subarray(0, info.regionStart), block, buf.subarray(info.regionEnd)]);
}

export function removeBlock(buf, info) {
  let start = info.regionStart;
  const end = info.regionEndAfterEol;
  const eolBuf = Buffer.from(info.eol);
  // 區塊在檔尾時，一併收掉 install 當初加的那一行空白；區塊後面還有內容就不碰空白行
  if (end === buf.length && start >= eolBuf.length * 2) {
    const before = buf.subarray(start - eolBuf.length * 2, start);
    if (before.equals(Buffer.concat([eolBuf, eolBuf]))) start -= eolBuf.length;
  }
  return Buffer.concat([buf.subarray(0, start), buf.subarray(end)]);
}

// ---------------------------------------------------------------------------
// 疑似既有詞表偵測（只呈現，不合併）
// ---------------------------------------------------------------------------

export function findGlossaryHits(buf, block, glossary) {
  const text = buf.toString('utf8');
  const lines = text.split('\n');
  const skip = new Set();
  if (block && block.kind === 'ok') {
    for (let n = block.beginLine; n <= block.endLine; n += 1) skip.add(n);
  }
  const srcAll = new Set();
  const perLine = [];
  lines.forEach((raw, idx) => {
    const no = idx + 1;
    if (skip.has(no)) return;
    const line = raw.replace(/\r$/, '');
    const src = [...glossary.src].filter((t) => line.includes(t));
    const dst = [...glossary.dst].filter((t) => line.includes(t));
    src.forEach((t) => srcAll.add(t));
    perLine.push({ no, line, src, dst, heading: line.includes(HEADING_HINT) });
  });
  const fileFlagged = srcAll.size >= 3;
  const hits = perLine.filter(
    (l) =>
      l.heading ||
      l.src.length >= 2 ||
      l.src.length + l.dst.length >= 3 ||
      (fileFlagged && l.src.length >= 1)
  );
  return hits.map((l) => ({ no: l.no, text: l.line.length > 120 ? `${l.line.slice(0, 117)}...` : l.line }));
}

// ---------------------------------------------------------------------------
// 目標解析
// ---------------------------------------------------------------------------

function expandPath(p, homedir, cwd) {
  let out = p;
  if (out === '~') out = homedir;
  else if (out.startsWith('~/')) out = path.join(homedir, out.slice(2));
  return path.resolve(cwd, out);
}

export function defaultTargetPath(name, env, homedir) {
  const nonEmpty = (v) => (typeof v === 'string' && v.trim() ? v : null);
  if (name === 'codex') {
    const home = nonEmpty(env.CODEX_HOME);
    return home ? path.join(home, 'AGENTS.md') : path.join(homedir, '.codex', 'AGENTS.md');
  }
  if (name === 'claude') {
    const dir = nonEmpty(env.CLAUDE_CONFIG_DIR);
    return dir ? path.join(dir, 'CLAUDE.md') : path.join(homedir, '.claude', 'CLAUDE.md');
  }
  return path.join(homedir, '.gemini', 'GEMINI.md');
}

export function resolveTargets({ targets = [], paths = [] }, { env, homedir, cwd }) {
  const names = [];
  for (const raw of targets) {
    const name = TARGET_ALIASES[raw] || raw;
    if (!TARGET_NAMES.includes(name)) {
      throw new Error(
        `不支援的 target "${raw}"（可選：${TARGET_NAMES.join(', ')}；Orca 沒有獨立規則檔，請改選它實際呼叫的 Agent）`
      );
    }
    if (!names.includes(name)) names.push(name);
  }
  const implicit = names.length === 0 && paths.length === 0;
  const list = [];
  for (const name of implicit ? TARGET_NAMES : names) {
    list.push({ label: name, path: path.resolve(defaultTargetPath(name, env, homedir)) });
  }
  paths.forEach((p) => list.push({ label: 'path', path: expandPath(p, homedir, cwd) }));
  return { targets: list, implicit };
}

// ---------------------------------------------------------------------------
// 檔案檢查（符號連結、硬連結、非一般檔案等異常）
// ---------------------------------------------------------------------------

function inspectTarget(tgt) {
  const info = {
    displayPath: tgt.path,
    realPath: tgt.path,
    exists: false,
    symlink: false,
    dirSymlink: false,
    buf: null,
    mode: null,
    problem: null,
    softProblem: false,
  };
  const dir = path.dirname(tgt.path);
  let realDir;
  try {
    const dirLst = fs.lstatSync(dir);
    info.dirSymlink = dirLst.isSymbolicLink();
    realDir = fs.realpathSync(dir);
    if (!fs.statSync(realDir).isDirectory()) throw new Error('not a directory');
  } catch (err) {
    info.problem = err.code === 'ENOENT' ? `目標目錄不存在：${dir}` : `無法存取目標目錄 ${dir}（${err.code || err.message}）`;
    info.softProblem = err.code === 'ENOENT';
    return info;
  }
  info.realPath = path.join(realDir, path.basename(tgt.path));

  let lst = null;
  try {
    lst = fs.lstatSync(tgt.path);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      info.problem = `無法讀取檔案狀態（${err.code || err.message}）`;
      return info;
    }
  }
  if (!lst) return info;

  if (lst.isSymbolicLink()) {
    info.symlink = true;
    try {
      info.realPath = fs.realpathSync(tgt.path);
    } catch (err) {
      info.problem = `符號連結無法解析（${err.code === 'ENOENT' ? '指向不存在的目標' : err.code || err.message}）`;
      return info;
    }
  }
  try {
    const st = fs.statSync(info.realPath);
    if (!st.isFile()) {
      info.problem = `目標不是一般檔案：${info.realPath}`;
      return info;
    }
    if (st.nlink > 1) {
      info.problem = '檔案有其他硬連結，原子寫入會切斷連結，已跳過';
      return info;
    }
    fs.accessSync(info.realPath, fs.constants.W_OK);
    fs.accessSync(path.dirname(info.realPath), fs.constants.W_OK);
    info.buf = fs.readFileSync(info.realPath);
    info.mode = st.mode & 0o7777;
    info.exists = true;
  } catch (err) {
    info.problem = `無法讀取或寫入（${err.code || err.message}）`;
  }
  return info;
}

// ---------------------------------------------------------------------------
// 建立計畫（每個目標一個 item）
// ---------------------------------------------------------------------------

export function backupDirFor(realPath) {
  return path.join(path.dirname(realPath), '.troy-mode-backups', 'rules');
}

export function listBackups(realPath) {
  const dir = backupDirFor(realPath);
  const base = path.basename(realPath);
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.startsWith(`${base}.`) && n.endsWith('.bak'))
    .sort()
    .map((n) => path.join(dir, n));
}

function lineDiff(a, b) {
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push(`- ${a[i]}`);
      i += 1;
    } else {
      out.push(`+ ${b[j]}`);
      j += 1;
    }
  }
  while (i < n) out.push(`- ${a[i++]}`);
  while (j < m) out.push(`+ ${b[j++]}`);
  return out;
}

function itemSnapshotId(item) {
  return sha256(
    Buffer.from(
      JSON.stringify({
        p: item.displayPath,
        r: item.realPath,
        e: item.exists,
        o: item.oldSha,
        a: item.action,
        n: item.newSha,
        b: item.blocks.map((x) => x.code),
        s: [item.symlink, item.dirSymlink],
      })
    )
  );
}

export function buildItem(command, tgt, { rulesText, glossary, backupFile }, flags = {}) {
  const info = inspectTarget(tgt);
  const item = {
    label: tgt.label,
    displayPath: info.displayPath,
    realPath: info.realPath,
    exists: info.exists,
    symlink: info.symlink,
    dirSymlink: info.dirSymlink,
    mode: info.mode,
    oldSha: info.buf ? sha256(info.buf) : null,
    oldSize: info.buf ? info.buf.length : 0,
    state: 'unknown',
    action: 'none',
    severity: 'info',
    reason: '',
    notes: [],
    blocks: [],
    glossaryHits: [],
    diff: [],
    newBuf: null,
    newSha: null,
    backupSource: null,
  };
  const skip = (reason, severity = 'warn') => {
    item.action = 'skip';
    item.severity = severity;
    item.reason = reason;
    return finish();
  };
  const finish = () => {
    if (item.newBuf) item.newSha = sha256(item.newBuf);
    if (WRITE_ACTIONS.has(item.action)) {
      if (item.symlink || item.dirSymlink) {
        const via = item.symlink ? '檔案本身是符號連結' : '所在目錄是符號連結';
        item.blocks.push({
          code: 'symlink',
          flag: '--follow-symlinks',
          reason: `${via}，解析後實際寫入：${item.realPath}`,
        });
      }
    }
    item.snapshotId = itemSnapshotId(item);
    return item;
  };

  if (item.symlink || item.dirSymlink) {
    item.notes.push(`符號連結解析路徑：${item.displayPath} → ${item.realPath}`);
  }
  if (info.problem) {
    item.state = 'unreadable';
    return skip(info.problem, info.softProblem ? 'info' : 'warn');
  }

  const body = buildBody(rulesText);
  const bodyHash = sha256(Buffer.from(body, 'utf8'));
  const buf = info.buf ?? Buffer.alloc(0);
  const block = findBlock(buf);

  if (!info.exists) item.state = 'missing-file';
  else if (block.kind === 'none') item.state = 'no-block';
  else if (block.kind === 'malformed') item.state = 'block-malformed';
  else if (!block.intact) item.state = 'block-edited';
  else item.state = block.recordedHash === bodyHash ? 'block-current' : 'block-outdated';

  if (block.kind !== 'malformed') {
    item.glossaryHits = findGlossaryHits(buf, block, glossary);
  }

  if (command === 'status') {
    item.action = 'none';
    return finish();
  }

  if (command === 'restore') {
    const list = listBackups(item.realPath);
    const chosen = backupFile ? path.resolve(backupFile) : list[list.length - 1];
    if (!chosen) return skip('找不到可還原的備份', 'warn');
    let bak;
    try {
      const st = fs.statSync(chosen);
      if (!st.isFile()) throw new Error('not file');
      bak = fs.readFileSync(chosen);
    } catch {
      return skip(`備份無法讀取：${chosen}`, 'warn');
    }
    item.backupSource = chosen;
    if (info.exists && sha256(bak) === item.oldSha) {
      item.action = 'unchanged';
      item.reason = '目前內容與該備份相同';
      return finish();
    }
    item.action = 'restore';
    item.newBuf = bak;
    item.reason = `以備份 ${chosen} 覆蓋目前檔案（還原前會先另存目前內容）`;
    item.diff = [`- 目前：${item.oldSize} bytes sha256:${(item.oldSha || '無').slice(0, 12)}`, `+ 備份：${bak.length} bytes sha256:${sha256(bak).slice(0, 12)}`];
    return finish();
  }

  // install / update / remove 共用的異常判斷
  if (block.kind === 'malformed') {
    return skip(`管理區塊標記異常，已保留原文不動：${block.reason}。請人工檢查後再試。`);
  }
  if (block.kind === 'ok' && !block.intact) {
    return skip(
      `管理區塊內容指紋不符（疑似被手動修改），已保留原文不動。若要重設，請手動刪除 L${block.beginLine}–L${block.endLine} 的區塊後重新 install。`
    );
  }

  if (command === 'install') {
    if (block.kind === 'ok') {
      item.action = 'unchanged';
      item.reason =
        item.state === 'block-current' ? '管理區塊已是最新版' : '已有管理區塊但版本較舊，請改用 rules update';
      return finish();
    }
    item.action = 'add';
    item.newBuf = addBlock(buf, body);
    item.reason = info.exists
      ? `附加管理區塊於檔尾，既有 ${item.oldSize} bytes 原文不變`
      : '建立新檔並寫入管理區塊';
    item.diff = buildBlockText(body).split('\n').map((l) => `+ ${l}`);
    if (item.glossaryHits.length > 0) {
      item.blocks.push({
        code: 'duplicate',
        flag: '--allow-duplicates',
        reason: `偵測到 ${item.glossaryHits.length} 行疑似既有詞表／用語規則；不會自動合併，原文保留`,
      });
    }
    return finish();
  }

  if (command === 'update') {
    if (block.kind === 'none') {
      return skip(info.exists ? '沒有管理區塊，請先執行 rules install' : '檔案不存在，請先執行 rules install', 'info');
    }
    if (item.state === 'block-current') {
      item.action = 'unchanged';
      item.reason = '管理區塊已是最新版';
      return finish();
    }
    item.action = 'replace';
    item.newBuf = replaceBlock(buf, block, body);
    item.reason = `僅替換 L${block.beginLine}–L${block.endLine} 管理區塊，區塊外位元組原樣保留`;
    item.diff = lineDiff(block.bodyText.split('\n'), body.split('\n')).slice(0, 80);
    return finish();
  }

  if (command === 'remove') {
    if (block.kind === 'none') {
      item.action = 'unchanged';
      item.reason = info.exists ? '沒有管理區塊，無需移除' : '檔案不存在';
      return finish();
    }
    item.action = 'remove';
    item.newBuf = removeBlock(buf, block);
    item.reason = `只移除 L${block.beginLine}–L${block.endLine} 管理區塊，區塊外位元組原樣保留`;
    item.diff = block.bodyText.split('\n').slice(0, 12).map((l) => `- ${l}`);
    return finish();
  }

  throw new Error(`未知的 rules 指令：${command}`);
}

function dedupeSharedFiles(items) {
  const seen = new Map();
  for (const it of items) {
    if (!it.exists) continue;
    const prev = seen.get(it.realPath);
    if (prev) {
      it.action = 'skip';
      it.severity = 'info';
      it.reason = `與 ${prev.label}（${prev.displayPath}）指向同一個實體檔案，只處理一次`;
      it.newBuf = null;
      it.newSha = null;
      it.blocks = [];
      it.snapshotId = itemSnapshotId(it);
    } else {
      seen.set(it.realPath, it);
    }
  }
}

export function globalSnapshot(items) {
  return sha256(Buffer.from(items.map((i) => `${i.displayPath}:${i.snapshotId}`).sort().join('\n')));
}

// ---------------------------------------------------------------------------
// 輸出
// ---------------------------------------------------------------------------

const STATE_TEXT = {
  'missing-file': '檔案尚不存在',
  'no-block': '尚無管理區塊',
  'block-current': '管理區塊已是最新',
  'block-outdated': '管理區塊有新版可更新',
  'block-edited': '管理區塊疑似被手動修改',
  'block-malformed': '管理區塊標記異常',
  unreadable: '無法讀取',
  unknown: '未知',
};

const ACTION_TEXT = {
  add: '新增管理區塊',
  replace: '替換管理區塊',
  remove: '移除管理區塊',
  restore: '從備份還原',
  unchanged: '無需變更',
  skip: '略過',
  none: '僅檢查',
};

function printItem(item, log) {
  log(`\n● ${item.label}  ${item.displayPath}`);
  if (item.notes.length) item.notes.forEach((n) => log(`  ${n}`));
  log(`  狀態：${STATE_TEXT[item.state] || item.state}`);
  log(`  動作：${ACTION_TEXT[item.action] || item.action}${item.reason ? `（${item.reason}）` : ''}`);
  for (const b of item.blocks) log(`  ⚠ 需明確同意（${b.flag}）：${b.reason}`);
  if (item.glossaryHits.length > 0) {
    log(`  疑似既有詞表／用語規則（${item.glossaryHits.length} 行，僅供檢視，不會自動合併或修改）：`);
    item.glossaryHits.slice(0, 20).forEach((h) => log(`    L${h.no}: ${h.text}`));
    if (item.glossaryHits.length > 20) log(`    …其餘 ${item.glossaryHits.length - 20} 行省略`);
  }
  if (item.diff.length > 0 && WRITE_ACTIONS.has(item.action)) {
    log('  差異預覽：');
    const limit = item.action === 'add' ? 8 : 60;
    item.diff.slice(0, limit).forEach((l) => log(`    ${l}`));
    if (item.diff.length > limit) log(`    …其餘 ${item.diff.length - limit} 行省略（完整內容即 rules/zh-TW.md）`);
  }
}

// ---------------------------------------------------------------------------
// 原子寫入
// ---------------------------------------------------------------------------

class SkipWrite extends Error {}

function readShaIfExists(p) {
  try {
    return sha256(fs.readFileSync(p));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

function makeBackup(item) {
  const dir = backupDirFor(item.realPath);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const rand = crypto.randomBytes(3).toString('hex');
  const dest = path.join(dir, `${path.basename(item.realPath)}.${stamp}-${rand}.bak`);
  fs.copyFileSync(item.realPath, dest, fs.constants.COPYFILE_EXCL);
  if (sha256(fs.readFileSync(dest)) !== item.oldSha) {
    fs.rmSync(dest, { force: true });
    throw new SkipWrite('備份驗證失敗（內容與原檔不一致），未寫入任何變更');
  }
  return dest;
}

function writeItem(item, hooks = {}) {
  const real = item.realPath;
  // 備份前先確認檔案仍是預覽時的內容，避免備份到、或覆蓋掉使用者剛做的修改
  if (readShaIfExists(real) !== item.oldSha) throw new SkipWrite('寫入前偵測到檔案已變更，已安全跳過');
  const backup = item.exists ? makeBackup(item) : null;

  const tmp = path.join(
    path.dirname(real),
    `.${path.basename(real)}.troy-tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  );
  activeTemps.add(tmp);
  try {
    const fd = fs.openSync(tmp, 'wx', 0o666);
    try {
      fs.writeSync(fd, item.newBuf, 0, item.newBuf.length);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (item.mode != null) fs.chmodSync(tmp, item.mode);
    hooks.afterTempWrite?.(item);
    if (readShaIfExists(real) !== item.oldSha) throw new SkipWrite('寫入前偵測到檔案已變更，已安全跳過');
    fs.renameSync(tmp, real);
    activeTemps.delete(tmp);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    activeTemps.delete(tmp);
    err.backup = backup;
    throw err;
  }
  if (readShaIfExists(real) !== item.newSha) {
    const e = new Error('寫入後驗證失敗：檔案內容與預期不符');
    e.backup = backup;
    throw e;
  }
  return backup;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

/**
 * @param {string} command install | update | remove | restore | status
 * @param {object} opts   { targets, paths, apply, yes, snapshot, followSymlinks, allowDuplicates, backup }
 * @param {object} ctx    { env, homedir, cwd, rulesText, log, confirm, hooks }
 */
export async function runRules(command, opts, ctx) {
  if (!COMMANDS.includes(command)) {
    throw new Error(`未知的 rules 子指令 "${command}"（可選：${COMMANDS.join(', ')}）`);
  }
  const log = ctx.log || console.log;
  const rulesText = ctx.rulesText;
  const glossary = parseGlossary(rulesText);
  const { targets, implicit } = resolveTargets(opts, ctx);
  const apply = Boolean(opts.apply) && command !== 'status';

  if (apply && implicit) {
    throw new Error('套用（--apply）必須明確指定 --target 或 --path；不指定目標時只提供預覽。');
  }
  if (opts.backup && (command !== 'restore' || targets.length !== 1)) {
    throw new Error('--backup 只能搭配 rules restore 且僅指定單一目標。');
  }

  const build = () => {
    const items = targets.map((t) =>
      buildItem(command, t, { rulesText, glossary, backupFile: opts.backup }, opts)
    );
    dedupeSharedFiles(items);
    return items;
  };

  const items = build();
  const prefix = apply ? '' : '[預覽] ';
  log(`${prefix}troy-mode rules ${command}（來源：rules/zh-TW.md）`);
  items.forEach((it) => printItem(it, log));
  const snapshot = globalSnapshot(items);
  log(`\n預覽快照：${snapshot.slice(0, 16)}`);

  const result = { items, snapshot, applied: [], skipped: [], failed: [], exitCode: 0 };

  if (command === 'status') return result;

  const writable = items.filter((i) => WRITE_ACTIONS.has(i.action));
  if (!apply) {
    if (writable.length > 0) {
      log(
        `\n以上為預覽，尚未寫入任何檔案。確認無誤後加上 --apply 套用（非互動環境需再加 --yes，並可加 --snapshot ${snapshot.slice(0, 16)} 綁定此份預覽）。`
      );
    } else {
      log('\n沒有需要寫入的變更。');
    }
    return result;
  }

  if (opts.snapshot) {
    if (opts.snapshot.length < 8 || !snapshot.startsWith(opts.snapshot)) {
      log(`\n✖ 預覽快照不符（指定 ${opts.snapshot}，目前 ${snapshot.slice(0, 16)}）：檔案或設定在預覽後有變動，未寫入任何檔案。請重新預覽。`);
      result.exitCode = 2;
      return result;
    }
  }

  const ready = [];
  for (const it of writable) {
    const unmet = it.blocks.filter(
      (b) =>
        !(b.code === 'symlink' && opts.followSymlinks) && !(b.code === 'duplicate' && opts.allowDuplicates)
    );
    if (unmet.length > 0) {
      result.skipped.push({ item: it, reason: unmet.map((b) => `${b.reason}（需 ${b.flag}）`).join('；') });
    } else {
      ready.push(it);
    }
  }
  for (const it of items) {
    if (it.action === 'skip' && it.severity === 'warn') result.skipped.push({ item: it, reason: it.reason });
  }

  if (ready.length > 0) {
    if (!opts.yes) {
      if (!ctx.confirm) throw new Error('非互動環境套用需明確加上 --yes（建議同時用 --snapshot 綁定預覽）。');
      const ok = await ctx.confirm(`確定套用上述 ${ready.length} 項變更？先備份、再原子寫入。(y/N) `);
      if (!ok) {
        log('已取消，未寫入任何檔案。');
        return result;
      }
    }
    await ctx.hooks?.afterConfirm?.();

    // 確認後重驗預覽快照：任何目標在預覽後有變動就跳過該目標
    const fresh = build();
    for (const it of ready) {
      const now = fresh.find((f) => f.displayPath === it.displayPath);
      if (!now || now.snapshotId !== it.snapshotId) {
        result.skipped.push({ item: it, reason: '預覽後檔案或環境已變更，預覽快照失效，已安全跳過（請重新預覽）' });
        continue;
      }
      try {
        const backup = writeItem(now, ctx.hooks);
        result.applied.push({ item: now, backup });
      } catch (err) {
        if (err instanceof SkipWrite) {
          result.skipped.push({ item: it, reason: err.message });
        } else {
          result.failed.push({ item: it, reason: err.message, backup: err.backup });
        }
      }
    }
  }

  log('\n=== 執行結果 ===');
  for (const r of result.applied) {
    log(`✔ [${ACTION_TEXT[r.item.action]}] ${r.item.label}  ${r.item.realPath}${r.backup ? `\n   備份：${r.backup}` : ''}`);
  }
  for (const r of result.skipped) log(`↷ [略過] ${r.item.label}  ${r.item.displayPath}：${r.reason}`);
  for (const r of result.failed) {
    log(`✖ [失敗] ${r.item.label}  ${r.item.displayPath}：${r.reason}${r.backup ? `（原檔未被改動，備份：${r.backup}）` : ''}`);
  }
  const unchanged = items.filter((i) => i.action === 'unchanged');
  for (const i of unchanged) log(`= [無需變更] ${i.label}  ${i.displayPath}：${i.reason}`);
  if (result.applied.length === 0 && result.failed.length === 0 && result.skipped.length === 0 && unchanged.length === 0) {
    log('沒有需要寫入的變更。');
  }

  if (result.failed.length > 0) result.exitCode = 1;
  else if (result.skipped.length > 0) result.exitCode = 2;
  return result;
}
