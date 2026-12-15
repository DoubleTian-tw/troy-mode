#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { formatInstallSummary, runInstallWizard } from '../lib/install-wizard.mjs';
import { dirsEqual, lstatSafe, statusOf, symlinkTargetMatches } from '../lib/install-plan.mjs';
import { cleanupTempFiles, COMMANDS as RULES_COMMANDS, runRules } from '../lib/rules-sync.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_ROOT = path.resolve(__dirname, '..');
const SKILLS_SRC = path.join(PKG_ROOT, 'skills');

const SUPPORTED_AGENTS = ['claude', 'codex', 'gemini'];
const VALID_SCOPES = ['global', 'project'];
const VALID_MODES = ['copy', 'link'];
const DEFAULT_REGISTRY_URL = 'https://registry.npmjs.org/troy-mode/latest';

function readPkg() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'));
}

function listAvailableSkills() {
  if (!fs.existsSync(SKILLS_SRC)) return [];
  return fs
    .readdirSync(SKILLS_SRC, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('troy-'))
    .map((entry) => entry.name)
    .sort();
}

function readSkillSummary(skillName) {
  const skillMdPath = path.join(SKILLS_SRC, skillName, 'SKILL.md');
  if (!fs.existsSync(skillMdPath)) return '';
  const content = fs.readFileSync(skillMdPath, 'utf8');
  const match = content.match(/^---\s*\n([\s\S]*?)\n---/);
  if (!match) return '';
  const descMatch = match[1].match(/^description:\s*(?:>-?\s*\n([\s\S]*?)(?=\n[a-zA-Z0-9_-]+:|\n*$)|(.+))/m);
  if (!descMatch) return '';
  const raw = (descMatch[1] || descMatch[2] || '').replace(/\s+/g, ' ').trim();
  return raw.replace(/^['"]|['"]$/g, '');
}

function resolvePaths(scope, cwd = process.cwd(), homeDir = os.homedir()) {
  if (scope === 'project') {
    return {
      canonicalDir: path.join(cwd, '.agents', 'skills'),
      agentDirs: {
        claude: path.join(cwd, '.claude', 'skills'),
        codex: path.join(cwd, '.codex', 'skills'),
        gemini: path.join(cwd, '.gemini', 'skills'),
      },
    };
  }
  return {
    canonicalDir: path.join(homeDir, '.agents', 'skills'),
    agentDirs: {
      claude: path.join(homeDir, '.claude', 'skills'),
      codex: path.join(homeDir, '.codex', 'skills'),
      gemini: path.join(homeDir, '.gemini', 'config', 'skills'),
    },
  };
}

function parseCsvList(value) {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function printHelp(pkg) {
  console.log(`troy-mode v${pkg.version}

用法：
  troy-mode [command] [options]

指令：
  install     安裝 troy-* skills 到本機或專案（預設指令；在終端機直接執行會開啟互動選單）
  update      依上次安裝紀錄（scope/mode/agents/skills）升級至最新版
  check       檢查本機已安裝版本與 npm 最新版差異
  uninstall   安全移除由本套件管理的 troy-* skills
  status      檢查目前安裝版本、狀態與 symlink 指向
  list        列出內建的所有 troy-* skills
  rules       （選用）把台灣繁中用語規則同步到 Agent 全域規則檔，預設僅預覽

選項：
  --scope <global|project>   安裝範圍（預設：global）
  --agents <list>            目標 agent，逗號分隔：claude,codex,gemini（預設：全部）
  --skills <list>            指定要處理的 skill，逗號分隔（預設：全部 troy-*）
  --mode <copy|link>         Canonical 層方式：copy 複製檔案 / link 連回本機 repo（預設：copy）
  --force                    若目標已存在同名非 symlink 目錄，先備份再覆蓋
  --offline                  略過 npm registry 線上版本檢查
  --json                     以 JSON 格式輸出（支援 check）
  --dry-run                  僅預覽將執行的動作，不實際寫入檔案
  -y, --yes                  跳過互動選單與確認，直接依預設／參數執行
                             （指定 --agents 時同樣不開選單）
  -h, --help                 顯示說明
  -v, --version              顯示版本

rules 指令：
  troy-mode rules <install|update|remove|restore|status> [選項]
    install   首次新增管理區塊（只附加於檔尾，既有內容原樣保留）
    update    只替換標記完整且未被手改的管理區塊
    remove    只移除管理區塊
    restore   從備份還原（還原前會先另存目前內容）
    status    只檢查狀態
  --target <list>            codex,claude,agy（agy 別名 gemini）；未指定時僅預覽全部
  --path <file>              指定規則檔路徑，可重複（~ 會展開）
  --apply                    確認預覽後實際寫入（必須明確指定 --target 或 --path）
  --yes                      非互動環境確認套用；互動環境會詢問
  --snapshot <id>            綁定預覽快照，檔案在預覽後有變動就中止
  --follow-symlinks          明確同意跟隨符號連結並寫入其解析後的真實路徑
  --allow-duplicates         已看過疑似既有詞表，仍同意新增管理區塊（不會合併）
  --backup <file>            restore 指定備份檔（預設最新一份）
  預設路徑：codex=$CODEX_HOME/AGENTS.md（否則 ~/.codex/AGENTS.md）、
            claude=$CLAUDE_CONFIG_DIR/CLAUDE.md（否則 ~/.claude/CLAUDE.md）、
            agy=~/.gemini/GEMINI.md

互動選單（終端機中執行 troy-mode 或 troy-mode install）：
  依序選工具、技能、範圍，最後確認真實寫入位置；↑↓ 移動、空白鍵切換、Enter 確認、
  ← 上一步、Esc 取消。取消不會寫入；搭配 --dry-run 只預覽。

範例：
  npx troy-mode                                     # 開啟互動選單
  npx troy-mode --dry-run                           # 互動選單，只預覽不寫入
  npx troy-mode install --scope project --agents claude,codex -y
  npx troy-mode install --mode link -y
  npx troy-mode@latest check
  npx troy-mode@latest update
  npx troy-mode status
  npx troy-mode uninstall --scope global -y
  npx troy-mode rules install                       # 預覽全部目標，不寫入
  npx troy-mode rules install --target claude --apply`);
}

function copyDirClean(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === '.DS_Store') continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirClean(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function createDirSymlink(target, linkPath) {
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(target, linkPath, type);
}

function backupExisting(targetPath) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const skillsDir = path.dirname(targetPath);
  const backupRoot = path.join(path.dirname(skillsDir), '.troy-mode-backups', stamp);
  fs.mkdirSync(backupRoot, { recursive: true });
  fs.renameSync(targetPath, path.join(backupRoot, path.basename(targetPath)));
}

function removeEntry(targetPath) {
  const stat = lstatSafe(targetPath);
  if (!stat) return;
  if (stat.isSymbolicLink() || stat.isFile()) {
    fs.unlinkSync(targetPath);
  } else {
    fs.rmSync(targetPath, { recursive: true, force: true });
  }
}

function getStateFilePath(scope, cwd = process.cwd(), homeDir = os.homedir()) {
  const { canonicalDir } = resolvePaths(scope, cwd, homeDir);
  return path.join(path.dirname(canonicalDir), '.troy-mode-state.json');
}

function readStateFile(scope) {
  const statePath = getStateFilePath(scope);
  if (!fs.existsSync(statePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? { ...parsed, statePath, inferred: false } : null;
  } catch {
    return null;
  }
}

function inferInstalledState(scope) {
  const { canonicalDir, agentDirs } = resolvePaths(scope);
  if (!fs.existsSync(canonicalDir)) return null;
  const installedSkills = fs
    .readdirSync(canonicalDir, { withFileTypes: true })
    .filter((entry) => entry.name.startsWith('troy-') && (entry.isDirectory() || entry.isSymbolicLink()))
    .map((entry) => entry.name)
    .sort();
  if (installedSkills.length === 0) return null;

  const firstStat = lstatSafe(path.join(canonicalDir, installedSkills[0]));
  const mode = firstStat?.isSymbolicLink() ? 'link' : 'copy';
  const agents = SUPPORTED_AGENTS.filter((agent) => {
    const dir = agentDirs[agent];
    return installedSkills.some((s) => Boolean(lstatSafe(path.join(dir, s))));
  });
  const available = listAvailableSkills();
  const skillsMode = available.every((s) => installedSkills.includes(s)) ? 'all' : 'custom';

  return {
    schemaVersion: 1,
    version: null,
    scope,
    mode,
    agents: agents.length > 0 ? agents : [...SUPPORTED_AGENTS],
    skillsMode,
    skills: installedSkills,
    updatedAt: null,
    statePath: getStateFilePath(scope),
    inferred: true,
  };
}

function readInstalledState(scope) {
  return readStateFile(scope) || inferInstalledState(scope);
}

function writeInstalledState(opts, targetSkills, pkg) {
  if (opts.dryRun) return;
  const statePath = getStateFilePath(opts.scope);
  const payload = {
    schemaVersion: 1,
    version: pkg.version,
    scope: opts.scope,
    mode: opts.mode,
    agents: [...opts.agents],
    skillsMode: opts.skillsExplicit ? 'custom' : 'all',
    skills: [...targetSkills],
    updatedAt: new Date().toISOString(),
  };
  if (opts.skipIdentical && fs.existsSync(statePath)) {
    // 互動流程重跑時，若紀錄內容沒變就不重寫（只有 updatedAt 不同不算變動）
    try {
      const { updatedAt: _prev, ...previous } = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      const { updatedAt: _next, ...next } = payload;
      if (JSON.stringify(previous) === JSON.stringify(next)) return;
    } catch {
      // 紀錄損毀就照常覆寫
    }
  }
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

function cleanupStateIfEmpty(scope, dryRun) {
  if (dryRun) return;
  const { canonicalDir } = resolvePaths(scope);
  const remaining = fs.existsSync(canonicalDir)
    ? fs.readdirSync(canonicalDir).filter((name) => name.startsWith('troy-'))
    : [];
  if (remaining.length === 0) {
    const statePath = getStateFilePath(scope);
    if (fs.existsSync(statePath)) fs.unlinkSync(statePath);
  }
}

function compareSemver(a, b) {
  if (!a || !b) return null;
  const parse = (v) => String(v).replace(/^v/i, '').split('-')[0].split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

async function fetchLatestNpmVersion(offline = false) {
  if (offline || process.env.TROY_MODE_OFFLINE === '1') {
    return { ok: false, reason: 'offline' };
  }
  const url = process.env.TROY_MODE_REGISTRY_URL || DEFAULT_REGISTRY_URL;
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) {
      return { ok: false, reason: `HTTP ${res.status}` };
    }
    const data = await res.json();
    if (!data || typeof data.version !== 'string') {
      return { ok: false, reason: 'invalid registry payload' };
    }
    return { ok: true, version: data.version };
  } catch (err) {
    return { ok: false, reason: err?.name === 'TimeoutError' ? 'timeout' : err.message };
  }
}

function prepareCanonicalSkill(skillName, canonicalDir, { mode, force, dryRun, skipIdentical }) {
  const srcDir = path.join(SKILLS_SRC, skillName);
  const destDir = path.join(canonicalDir, skillName);
  const existing = lstatSafe(destDir);

  if (mode === 'link') {
    if (symlinkTargetMatches(destDir, srcDir)) {
      return { action: 'unchanged', path: destDir };
    }
    if (existing) {
      if (!existing.isSymbolicLink() && !force) {
        return { action: 'skipped', reason: '已存在非 symlink 目錄（可加 --force 備份覆蓋）', path: destDir };
      }
      if (!dryRun) {
        if (!existing.isSymbolicLink() && force) {
          backupExisting(destDir);
        } else {
          removeEntry(destDir);
        }
      }
    }
    if (!dryRun) {
      fs.mkdirSync(canonicalDir, { recursive: true });
      createDirSymlink(srcDir, destDir);
    }
    return { action: 'linked', path: destDir, target: srcDir, existed: Boolean(existing) };
  }

  // mode === 'copy'
  if (skipIdentical && existing && existing.isDirectory() && dirsEqual(srcDir, destDir)) {
    return { action: 'unchanged', path: destDir };
  }
  if (existing) {
    if (existing.isSymbolicLink()) {
      if (!force) {
        return { action: 'skipped', reason: '目前為 symlink（可加 --force 改為實體複製）', path: destDir };
      }
      if (!dryRun) removeEntry(destDir);
    } else {
      // Updating previously copied directory: safe to replace unless we want backup on --force
      if (!dryRun) {
        if (force) {
          backupExisting(destDir);
        } else {
          fs.rmSync(destDir, { recursive: true, force: true });
        }
      }
    }
  }
  if (!dryRun) {
    copyDirClean(srcDir, destDir);
  }
  return { action: existing ? 'updated' : 'copied', path: destDir, existed: Boolean(existing) };
}

function linkAgentSkill(skillName, canonicalDir, agentDir, { force, dryRun }) {
  const canonicalSkillDir = path.join(canonicalDir, skillName);
  const linkPath = path.join(agentDir, skillName);
  const existing = lstatSafe(linkPath);

  if (symlinkTargetMatches(linkPath, canonicalSkillDir)) {
    return { action: 'unchanged', path: linkPath };
  }

  if (existing) {
    if (!existing.isSymbolicLink() && !force) {
      return { action: 'skipped', reason: '已存在非 symlink 目錄（可加 --force 備份覆蓋）', path: linkPath };
    }
    if (!dryRun) {
      if (!existing.isSymbolicLink() && force) {
        backupExisting(linkPath);
      } else {
        removeEntry(linkPath);
      }
    }
  }

  if (!dryRun) {
    fs.mkdirSync(agentDir, { recursive: true });
    try {
      createDirSymlink(canonicalSkillDir, linkPath);
    } catch (err) {
      if (process.platform === 'win32') {
        copyDirClean(canonicalSkillDir, linkPath);
        return { action: 'copied-fallback', path: linkPath, existed: Boolean(existing) };
      }
      throw err;
    }
  }
  return { action: 'linked', path: linkPath, target: canonicalSkillDir, existed: Boolean(existing) };
}

function shouldRunWizard(opts) {
  // 與舊行為一致：-y 或明確指定 --agents 視為腳本用法，不開選單；非 TTY 也不開
  return !opts.yes && !opts.agentsExplicit && Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

function describeScope(scope, cwd = process.cwd(), homeDir = os.homedir()) {
  const paths = resolvePaths(scope, cwd, homeDir);
  if (scope === 'global') {
    return { ...paths, root: homeDir, label: '全域', hint: '所有專案都能用' };
  }
  const sameAsHome = fs.existsSync(cwd) && fs.existsSync(homeDir) && fs.realpathSync(cwd) === fs.realpathSync(homeDir);
  return {
    ...paths,
    root: cwd,
    label: '目前專案',
    hint: '只裝在目前所在的資料夾',
    warning: sameAsHome ? '目前所在的資料夾就是你的家目錄，「目前專案」會寫到跟全域相同的位置。' : '',
  };
}

/**
 * 依目前選擇列出每個項目的狀態（新增／更新／相同／衝突），不寫入任何檔案。
 * 直接重用實際安裝的函式並強制 dryRun，所以預覽與實際結果一致。
 */
function planInstall(opts, { scope, agents, skills }) {
  return applyInstall(
    { ...opts, scope, agents, dryRun: true, skipIdentical: true, reportBlocked: true },
    skills
  );
}

function applyInstall(opts, targetSkills, onRecord) {
  const { canonicalDir, agentDirs } = resolvePaths(opts.scope);
  const records = [];
  const emit = (record) => {
    records.push(record);
    if (onRecord) onRecord(record);
  };

  for (const skill of targetSkills) {
    const res = prepareCanonicalSkill(skill, canonicalDir, opts);
    emit({ ...res, kind: 'canonical', skill });
    if (res.action === 'skipped') {
      if (opts.reportBlocked) {
        for (const agent of opts.agents) {
          emit({
            kind: 'agent',
            agent,
            skill,
            action: 'skipped',
            reason: '共用層有衝突，這個連結沒有建立',
            path: path.join(agentDirs[agent], skill),
          });
        }
      }
      continue;
    }

    for (const agent of opts.agents) {
      const linkRes = linkAgentSkill(skill, canonicalDir, agentDirs[agent], opts);
      emit({ ...linkRes, kind: 'agent', agent, skill });
    }
  }
  return records;
}

function logInstallRecord(record, prefix) {
  if (record.kind === 'canonical') {
    if (record.action === 'skipped') {
      console.log(`${prefix}[skip] canonical ${record.skill}: ${record.reason}`);
    } else {
      console.log(`${prefix}[${record.action}] ${record.path}`);
    }
  } else if (record.action === 'skipped') {
    console.log(`${prefix}  [skip] ${record.agent}: ${record.reason}`);
  } else {
    console.log(`${prefix}  [${record.action}] ${record.agent} -> ${record.path}`);
  }
}

async function runInstallInteractive(opts, availableSkills, targetSkills, pkg) {
  const cwd = process.cwd();
  const homeDir = os.homedir();
  const result = await runInstallWizard({
    input: process.stdin,
    output: process.stdout,
    env: process.env,
    agents: SUPPORTED_AGENTS,
    skills: availableSkills,
    initial: { agents: opts.agents, skills: targetSkills, scope: opts.scope },
    mode: opts.mode,
    dryRun: opts.dryRun,
    describeSkill: (skill) => readSkillSummary(skill),
    scopeInfo: (scope) => describeScope(scope, cwd, homeDir),
    planFor: (selection) => planInstall(opts, selection),
  });

  if (result.status === 'cancelled') {
    console.log('已取消，沒有寫入任何檔案。');
    return;
  }

  const chosen = {
    ...opts,
    scope: result.scope,
    agents: result.agents,
    skills: result.skills,
    skillsExplicit: result.skills.length !== availableSkills.length,
    skipIdentical: true,
    reportBlocked: true,
  };
  const records = opts.dryRun ? result.records : applyInstall(chosen, result.skills);

  // 只有衝突、完全沒有可安裝項目時不建立安裝紀錄；內容相同時 writeInstalledState 會自行略過重寫
  const touched = records.some((record) => ['new', 'update', 'same'].includes(statusOf(record)));
  if (!opts.dryRun && touched) writeInstalledState(chosen, result.skills, pkg);

  console.log('');
  for (const line of formatInstallSummary({
    records,
    dryRun: opts.dryRun,
    agents: result.agents,
    scopeInfo: describeScope(result.scope, cwd, homeDir),
    mode: opts.mode,
  })) {
    console.log(line);
  }
}

async function runInstall(opts, pkg) {
  const availableSkills = listAvailableSkills();
  const targetSkills = opts.skillsExplicit ? opts.skills : availableSkills;

  for (const s of targetSkills) {
    if (!availableSkills.includes(s)) {
      throw new Error(`找不到 skill "${s}"（可用：${availableSkills.join(', ')}）`);
    }
  }

  if (shouldRunWizard(opts)) {
    await runInstallInteractive(opts, availableSkills, targetSkills, pkg);
    return;
  }

  const { canonicalDir } = resolvePaths(opts.scope);
  const prefix = opts.dryRun ? '[dry-run] ' : '';

  console.log(`\n${prefix}troy-mode v${pkg.version} — 安裝開始`);
  console.log(`- Scope: ${opts.scope}`);
  console.log(`- Mode: ${opts.mode}`);
  console.log(`- Canonical: ${canonicalDir}`);
  console.log(`- Agents: ${opts.agents.join(', ')}`);
  console.log(`- Skills (${targetSkills.length}): ${targetSkills.join(', ')}\n`);

  const records = applyInstall(opts, targetSkills, (record) => logInstallRecord(record, prefix));
  const skippedCount = records.filter((record) => record.action === 'skipped').length;

  writeInstalledState(opts, targetSkills, pkg);

  console.log(
    skippedCount > 0
      ? `\n${prefix}完成（有 ${skippedCount} 個項目因既有衝突而略過，詳見上方提示）。`
      : `\n${prefix}完成！所有選定的 skills 與 agent 連結已同步。`
  );
}

async function runStatus(opts, pkg) {
  const availableSkills = listAvailableSkills();
  const targetSkills = opts.skillsExplicit ? opts.skills : availableSkills;
  const { canonicalDir, agentDirs } = resolvePaths(opts.scope);
  const state = readInstalledState(opts.scope);
  const remote = await fetchLatestNpmVersion(opts.offline);

  const installedLabel = !state
    ? '未安裝'
    : state.version
      ? `v${state.version} (${state.mode})`
      : `未知（舊版未記錄, ${state.mode}）`;

  let remoteLabel = '略過（離線）';
  if (remote.ok) {
    const cmp = state?.version ? compareSemver(remote.version, state.version) : null;
    if (cmp === 1) {
      remoteLabel = `v${remote.version}（有更新可用！執行 npx troy-mode@latest update）`;
    } else if (cmp === 0) {
      remoteLabel = `v${remote.version}（已是最新）`;
    } else {
      remoteLabel = `v${remote.version}`;
    }
  } else if (!opts.offline && process.env.TROY_MODE_OFFLINE !== '1') {
    remoteLabel = `無法查詢 (${remote.reason})`;
  }

  console.log(`troy-mode CLI v${pkg.version} — 狀態檢查 (scope: ${opts.scope})`);
  console.log(`- 本機已安裝：${installedLabel}`);
  console.log(`- npm 最新版：${remoteLabel}`);
  console.log(`- Canonical：${canonicalDir}\n`);

  for (const skill of targetSkills) {
    const cPath = path.join(canonicalDir, skill);
    const cStat = lstatSafe(cPath);
    let cStatus = 'missing';
    if (cStat) {
      if (cStat.isSymbolicLink()) {
        const target = fs.readlinkSync(cPath);
        const exists = fs.existsSync(cPath);
        cStatus = exists ? `symlink -> ${target}` : `broken symlink -> ${target}`;
      } else {
        cStatus = 'installed (copy)';
      }
    }

    const agentStatuses = opts.agents.map((agent) => {
      const aPath = path.join(agentDirs[agent], skill);
      const aStat = lstatSafe(aPath);
      if (!aStat) return `${agent}: missing`;
      if (aStat.isSymbolicLink()) {
        if (!fs.existsSync(aPath)) return `${agent}: broken-link`;
        return symlinkTargetMatches(aPath, cPath) ? `${agent}: ok` : `${agent}: other-link`;
      }
      return `${agent}: dir(non-link)`;
    });

    console.log(`- ${skill}`);
    console.log(`  canonical: ${cStatus}`);
    console.log(`  agents:    ${agentStatuses.join(' | ')}`);
  }
}

async function runCheck(opts, pkg) {
  const state = readInstalledState(opts.scope);
  const remote = await fetchLatestNpmVersion(opts.offline);
  const installedVersion = state?.version || null;

  let updateAvailable = false;
  let hint = '';

  if (!state) {
    hint = `尚未安裝於 ${opts.scope}，請執行 npx troy-mode@latest install --scope ${opts.scope}`;
  } else if (state.mode === 'link') {
    const cmp = remote.ok && installedVersion ? compareSemver(remote.version, installedVersion) : null;
    updateAvailable = cmp === 1;
    hint = '目前為 link 開發模式：請在 repo 執行 git pull（若有新增 skill 再跑 node bin/cli.mjs install --mode link -y）';
  } else if (remote.ok) {
    const cmp = installedVersion ? compareSemver(remote.version, installedVersion) : compareSemver(remote.version, pkg.version);
    updateAvailable = installedVersion ? cmp === 1 : true;
    hint = updateAvailable
      ? `有新版可用，執行 npx troy-mode@latest update --scope ${opts.scope} 即可依原設定升級`
      : '目前已是最新版本';
  } else {
    const localCmp = installedVersion ? compareSemver(pkg.version, installedVersion) : null;
    updateAvailable = localCmp === 1;
    hint = updateAvailable
      ? `目前 CLI (v${pkg.version}) 比本機安裝紀錄新，可執行 troy-mode update --scope ${opts.scope}`
      : `無法連線查詢 npm（${remote.reason}）`;
  }

  const report = {
    scope: opts.scope,
    cliVersion: pkg.version,
    installed: Boolean(state),
    installedVersion,
    inferred: state?.inferred ?? false,
    mode: state?.mode || null,
    agents: state?.agents || [],
    skillsMode: state?.skillsMode || null,
    skillsCount: state?.skills?.length || 0,
    latestVersion: remote.ok ? remote.version : null,
    remoteStatus: remote.ok ? 'ok' : remote.reason,
    updateAvailable,
    hint,
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`troy-mode 版本檢查 (scope: ${opts.scope})`);
  console.log(`- 本機已安裝：${!state ? '未安裝' : installedVersion ? `v${installedVersion}` : '未知（舊版未記錄）'} (${state ? `${state.mode} / ${state.agents.join(',')}` : '-'})`);
  console.log(`- 目前 CLI 版：v${pkg.version}`);
  console.log(`- npm 最新版：${remote.ok ? `v${remote.version}` : `無法查詢 (${remote.reason})`}`);
  console.log(`- 建議動作：${hint}`);
}

async function runUpdate(opts, pkg) {
  const state = readInstalledState(opts.scope);
  if (!state) {
    throw new Error(`尚未偵測到 ${opts.scope} 範圍的安裝紀錄，請先執行：npx troy-mode@latest install --scope ${opts.scope}`);
  }

  const remote = await fetchLatestNpmVersion(opts.offline);
  if (
    state.mode !== 'link' &&
    remote.ok &&
    compareSemver(remote.version, pkg.version) === 1 &&
    !opts.force
  ) {
    throw new Error(
      `目前執行的 CLI 為 v${pkg.version}，但 npm 最新版為 v${remote.version}。請改用最新 CLI 執行：\n  npx troy-mode@latest update --scope ${opts.scope}`
    );
  }

  const available = listAvailableSkills();
  const resolvedMode = opts.modeExplicit ? opts.mode : state.mode;
  const resolvedAgents = opts.agentsExplicit ? opts.agents : state.agents;
  const resolvedSkillsExplicit = opts.skillsExplicit || state.skillsMode === 'custom';
  const resolvedSkills = opts.skillsExplicit
    ? opts.skills
    : state.skillsMode === 'custom'
      ? state.skills.filter((s) => available.includes(s))
      : available;

  console.log(
    `套用既有安裝設定更新 (scope: ${opts.scope}, mode: ${resolvedMode}, agents: ${resolvedAgents.join(',')}, skills: ${resolvedSkillsExplicit ? resolvedSkills.join(',') : `全部 ${resolvedSkills.length} 個`})`
  );

  await runInstall(
    {
      ...opts,
      mode: resolvedMode,
      agents: resolvedAgents,
      skills: resolvedSkills,
      skillsExplicit: resolvedSkillsExplicit,
      yes: true,
    },
    pkg
  );
}

async function runUninstall(opts, pkg) {
  const availableSkills = listAvailableSkills();
  const targetSkills = opts.skillsExplicit ? opts.skills : availableSkills;
  const { canonicalDir, agentDirs } = resolvePaths(opts.scope);
  const prefix = opts.dryRun ? '[dry-run] ' : '';

  if (!opts.yes && !opts.dryRun && process.stdin.isTTY && process.stdout.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const ans = await rl.question(
        `確定要移除 ${opts.scope} 範圍內的 ${targetSkills.length} 個 troy-* skills 嗎？(y/N) `
      );
      if (!/^y(es)?$/i.test(ans.trim())) {
        console.log('已取消。');
        return;
      }
    } finally {
      rl.close();
    }
  }

  console.log(`${prefix}troy-mode v${pkg.version} — 移除開始 (scope: ${opts.scope})`);

  for (const skill of targetSkills) {
    for (const agent of opts.agents) {
      const aPath = path.join(agentDirs[agent], skill);
      const aStat = lstatSafe(aPath);
      if (!aStat) continue;
      const canonicalSkill = path.join(canonicalDir, skill);
      const isManagedLink =
        aStat.isSymbolicLink() &&
        (symlinkTargetMatches(aPath, canonicalSkill) || opts.force);

      if (isManagedLink) {
        if (!opts.dryRun) removeEntry(aPath);
        console.log(`${prefix}[removed] ${aPath}`);
      } else {
        console.log(`${prefix}[skip] ${aPath}（非本套件 symlink，加 --force 才會移除）`);
      }
    }

    // Only remove canonical if removing all agents or no managed symlinks remain
    const cPath = path.join(canonicalDir, skill);
    const cStat = lstatSafe(cPath);
    if (cStat) {
      const stillReferenced = SUPPORTED_AGENTS.some((agent) => {
        const aPath = path.join(agentDirs[agent], skill);
        return Boolean(lstatSafe(aPath)) && symlinkTargetMatches(aPath, cPath);
      });
      if (!stillReferenced || opts.force) {
        if (!opts.dryRun) removeEntry(cPath);
        console.log(`${prefix}[removed] ${cPath}`);
      } else {
        console.log(`${prefix}[kept] ${cPath}（仍有其他 agent 連結）`);
      }
    }
  }

  cleanupStateIfEmpty(opts.scope, opts.dryRun);
}

function runList(pkg) {
  const skills = listAvailableSkills();
  console.log(`troy-mode v${pkg.version} — 內建 ${skills.length} 個 Skills：\n`);
  for (const skill of skills) {
    const summary = readSkillSummary(skill);
    console.log(`- ${skill}`);
    if (summary) console.log(`  ${summary}`);
  }
}

async function confirmOnTty(question) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

async function runRulesCommand(sub, values) {
  if (!sub || !RULES_COMMANDS.includes(sub)) {
    throw new Error(`用法：troy-mode rules <${RULES_COMMANDS.join('|')}> [--target codex,claude,agy] [--path <file>] [--apply]`);
  }
  const rulesPath = path.join(PKG_ROOT, 'rules', 'zh-TW.md');
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const onSigint = () => {
    cleanupTempFiles();
    process.exit(130);
  };
  process.once('SIGINT', onSigint);
  try {
    const result = await runRules(
      sub,
      {
        targets: values.target ? parseCsvList(values.target) : [],
        paths: values.path || [],
        apply: values.apply,
        yes: values.yes,
        snapshot: values.snapshot,
        followSymlinks: values['follow-symlinks'],
        allowDuplicates: values['allow-duplicates'],
        backup: values.backup,
      },
      {
        env: process.env,
        homedir: os.homedir(),
        cwd: process.cwd(),
        rulesText: fs.readFileSync(rulesPath, 'utf8'),
        log: (line) => console.log(line),
        confirm: interactive ? async (q) => confirmOnTty(q) : null,
      }
    );
    if (result.exitCode) process.exitCode = result.exitCode;
  } finally {
    process.removeListener('SIGINT', onSigint);
  }
}

async function main() {
  const pkg = readPkg();
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      scope: { type: 'string', default: 'global' },
      agents: { type: 'string' },
      skills: { type: 'string' },
      mode: { type: 'string', default: 'copy' },
      force: { type: 'boolean', default: false },
      offline: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      yes: { type: 'boolean', short: 'y', default: false },
      target: { type: 'string' },
      path: { type: 'string', multiple: true },
      apply: { type: 'boolean', default: false },
      snapshot: { type: 'string' },
      'follow-symlinks': { type: 'boolean', default: false },
      'allow-duplicates': { type: 'boolean', default: false },
      backup: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', short: 'v', default: false },
    },
  });

  if (values.help) {
    printHelp(pkg);
    return;
  }
  if (values.version) {
    console.log(pkg.version);
    return;
  }

  const command = positionals[0] || 'install';
  if (!['install', 'update', 'check', 'uninstall', 'status', 'list', 'rules'].includes(command)) {
    throw new Error(`未知指令 "${command}"，請執行 troy-mode --help 查看用法。`);
  }

  if (command === 'rules') {
    await runRulesCommand(positionals[1], values);
    return;
  }

  if (!VALID_SCOPES.includes(values.scope)) {
    throw new Error(`無效的 --scope "${values.scope}"（可選：${VALID_SCOPES.join(', ')}）`);
  }
  if (!VALID_MODES.includes(values.mode)) {
    throw new Error(`無效的 --mode "${values.mode}"（可選：${VALID_MODES.join(', ')}）`);
  }

  const agents = values.agents ? parseCsvList(values.agents) : [...SUPPORTED_AGENTS];
  for (const a of agents) {
    if (!SUPPORTED_AGENTS.includes(a)) {
      throw new Error(`不支援的 agent "${a}"（可選：${SUPPORTED_AGENTS.join(', ')}）`);
    }
  }

  const opts = {
    scope: values.scope,
    mode: values.mode,
    modeExplicit: process.argv.some((arg) => arg === '--mode' || arg.startsWith('--mode=')),
    agents,
    agentsExplicit: Boolean(values.agents),
    skills: values.skills ? parseCsvList(values.skills) : [],
    skillsExplicit: Boolean(values.skills),
    force: values.force,
    offline: values.offline,
    json: values.json,
    dryRun: values['dry-run'],
    yes: values.yes,
  };

  if (command === 'list') {
    runList(pkg);
  } else if (command === 'status') {
    await runStatus(opts, pkg);
  } else if (command === 'check') {
    await runCheck(opts, pkg);
  } else if (command === 'update') {
    await runUpdate(opts, pkg);
  } else if (command === 'uninstall') {
    await runUninstall(opts, pkg);
  } else {
    await runInstall(opts, pkg);
  }
}

main().catch((err) => {
  console.error(`錯誤：${err.message}`);
  process.exit(1);
});
