import fs from 'node:fs';
import path from 'node:path';

// 安裝流程共用的檔案系統小工具，以及「預覽／結果」計數用的純函式。
// 只讀取檔案系統，這裡的函式都不會寫入任何東西。

export const AGENT_LABELS = {
  claude: 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini / Antigravity',
};

export const SHARED_LABEL = '共用層';

export function lstatSafe(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

export function symlinkTargetMatches(linkPath, expectedTarget) {
  const stat = lstatSafe(linkPath);
  if (!stat || !stat.isSymbolicLink()) return false;
  const rawTarget = fs.readlinkSync(linkPath);
  const resolved = path.resolve(path.dirname(linkPath), rawTarget);
  return resolved === path.resolve(expectedTarget);
}

function copyableEntries(dir) {
  // 與 copyDirClean 一致：只會複製一般檔案與資料夾，並略過 .DS_Store
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.name !== '.DS_Store' && (entry.isDirectory() || entry.isFile()));
}

/**
 * 比較來源與已安裝的資料夾內容是否完全相同（名稱、型別、位元組）。
 * 目的資料夾若多了檔案、符號連結或型別不同，一律視為不同。
 */
export function dirsEqual(srcDir, destDir) {
  const destStat = lstatSafe(destDir);
  if (!destStat || !destStat.isDirectory()) return false;
  const srcEntries = copyableEntries(srcDir);
  const destEntries = fs.readdirSync(destDir, { withFileTypes: true }).filter((e) => e.name !== '.DS_Store');
  if (srcEntries.length !== destEntries.length) return false;
  const destByName = new Map(destEntries.map((e) => [e.name, e]));
  for (const srcEntry of srcEntries) {
    const destEntry = destByName.get(srcEntry.name);
    if (!destEntry) return false;
    const srcPath = path.join(srcDir, srcEntry.name);
    const destPath = path.join(destDir, srcEntry.name);
    if (srcEntry.isDirectory()) {
      if (!destEntry.isDirectory() || !dirsEqual(srcPath, destPath)) return false;
    } else {
      if (!destEntry.isFile()) return false;
      if (fs.statSync(srcPath).size !== fs.statSync(destPath).size) return false;
      if (Buffer.compare(fs.readFileSync(srcPath), fs.readFileSync(destPath)) !== 0) return false;
    }
  }
  return true;
}

/**
 * 解析「實際會寫入的位置」：沿著最近一個已存在的上層資料夾做 realpath，
 * 再接回尚未建立的部分。若 ~/.claude/skills 其實是指向別處的符號連結，
 * 這裡會顯示真正的落點。
 */
export function realTarget(targetPath) {
  const missing = [];
  let current = path.resolve(targetPath);
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...missing.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(targetPath);
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

/** 把 install 原語回傳的 action 轉成使用者看得懂的四種狀態。 */
export function statusOf(record) {
  if (record.action === 'unchanged') return 'same';
  if (record.action === 'skipped') return 'conflict';
  return record.existed ? 'update' : 'new';
}

export const STATUS_LABELS = {
  new: '新增',
  update: '更新',
  same: '相同略過',
  conflict: '衝突略過',
};

function emptyCounts() {
  return { new: 0, update: 0, same: 0, conflict: 0 };
}

/** 依目標（shared / claude / codex / gemini）統計各狀態的項目數。 */
export function tally(records) {
  const result = { shared: emptyCounts() };
  for (const record of records) {
    const key = record.kind === 'canonical' ? 'shared' : record.agent;
    result[key] ||= emptyCounts();
    result[key][statusOf(record)] += 1;
  }
  return result;
}

/** 把安裝原語的技術性略過原因改成白話說明（互動畫面專用）。 */
export function friendlyReason(record) {
  const reason = record.reason || '';
  if (reason.includes('非 symlink')) return '這裡已經有同名資料夾（不是本工具建立的連結），沒有動它';
  if (reason.includes('目前為 symlink')) return '這裡目前是符號連結，而安裝方式是複製，沒有動它';
  return reason;
}

export function formatCounts(counts) {
  return `新增 ${counts.new}、更新 ${counts.update}、相同略過 ${counts.same}、衝突略過 ${counts.conflict}`;
}

export function hasWork(records) {
  return records.some((record) => {
    const status = statusOf(record);
    return status === 'new' || status === 'update';
  });
}

export function conflictsOf(records) {
  return records.filter((record) => statusOf(record) === 'conflict');
}
