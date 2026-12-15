#!/usr/bin/env node

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dirsEqual, friendlyReason, tally } from '../lib/install-plan.mjs';
import { formatInstallSummary, runInstallWizard } from '../lib/install-wizard.mjs';
import { displayWidth, normalizeKey, truncate } from '../lib/tui.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin', 'cli.mjs');
const KEY = { up: '\x1b[A', down: '\x1b[B', left: '\x1b[D', enter: '\r', space: ' ', ctrlC: '\x03' };

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `troy-mode-${prefix}-`));
}

function fakeTty() {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => input;
  const output = new PassThrough();
  output.isTTY = true;
  output.columns = 100;
  output.rows = 30;
  let text = '';
  output.on('data', (chunk) => {
    text += chunk.toString('utf8');
  });
  return { input, output, text: () => text };
}

function wizardCtx(tty, overrides = {}) {
  const skills = ['troy-a', 'troy-b', 'troy-c'];
  return {
    input: tty.input,
    output: tty.output,
    env: { NO_COLOR: '1' },
    agents: ['claude', 'codex', 'gemini'],
    skills,
    initial: { agents: ['claude', 'codex', 'gemini'], skills, scope: 'global' },
    mode: 'copy',
    dryRun: false,
    describeSkill: (name) => `${name} 說明`,
    scopeInfo: (scope) => ({
      label: scope === 'global' ? '全域' : '目前專案',
      hint: '',
      root: os.tmpdir(),
      canonicalDir: path.join(os.tmpdir(), 'troy-wizard-none', scope, '.agents', 'skills'),
      agentDirs: {
        claude: path.join(os.tmpdir(), 'troy-wizard-none', scope, '.claude', 'skills'),
        codex: path.join(os.tmpdir(), 'troy-wizard-none', scope, '.codex', 'skills'),
        gemini: path.join(os.tmpdir(), 'troy-wizard-none', scope, '.gemini', 'skills'),
      },
    }),
    planFor: ({ agents, skills: chosen }) => [
      ...chosen.map((skill) => ({ kind: 'canonical', skill, action: 'copied', existed: false })),
      ...agents.flatMap((agent) => chosen.map((skill) => ({ kind: 'agent', agent, skill, action: 'linked', existed: false }))),
    ],
    ...overrides,
  };
}

async function drive(tty, keys, ctx) {
  const promise = runInstallWizard(ctx);
  for (const key of keys) {
    tty.input.write(key);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return promise;
}

test('displayWidth / truncate 以全形 2 欄計算，且不超過上限', () => {
  assert.equal(displayWidth('安裝abc'), 7);
  assert.equal(displayWidth('\x1b[1m安裝\x1b[0m'), 4);
  assert.ok(displayWidth(truncate('這是一段很長的中文字串用來測試截斷', 11)) <= 11);
  assert.equal(truncate('short', 10), 'short');
});

test('normalizeKey 對應預期動作', () => {
  assert.equal(normalizeKey(' ', { name: 'space' }), 'space');
  assert.equal(normalizeKey('\r', { name: 'return' }), 'enter');
  assert.equal(normalizeKey('\x03', { name: 'c', ctrl: true }), 'cancel');
  assert.equal(normalizeKey(undefined, { name: 'escape' }), 'cancel');
  assert.equal(normalizeKey(undefined, { name: 'left' }), 'back');
  assert.equal(normalizeKey('x', { name: 'x' }), null);
});

test('dirsEqual：內容相同為真，多檔、改內容為假', () => {
  const dir = tmpDir('dirs');
  try {
    const a = path.join(dir, 'a');
    const b = path.join(dir, 'b');
    for (const d of [a, b]) {
      fs.mkdirSync(path.join(d, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(d, 'SKILL.md'), 'hello');
      fs.writeFileSync(path.join(d, 'sub', 'x.txt'), 'x');
    }
    fs.writeFileSync(path.join(b, '.DS_Store'), 'ignored');
    assert.equal(dirsEqual(a, b), true);
    fs.writeFileSync(path.join(b, 'extra.txt'), 'x');
    assert.equal(dirsEqual(a, b), false);
    fs.rmSync(path.join(b, 'extra.txt'));
    fs.writeFileSync(path.join(b, 'sub', 'x.txt'), 'changed');
    assert.equal(dirsEqual(a, b), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('預設：連按 Enter 會回傳全部工具與技能、全域範圍', async () => {
  const tty = fakeTty();
  const result = await drive(tty, [KEY.enter, KEY.enter, KEY.enter, KEY.enter], wizardCtx(tty));
  assert.equal(result.status, 'confirmed');
  assert.deepEqual(result.agents, ['claude', 'codex', 'gemini']);
  assert.deepEqual(result.skills, ['troy-a', 'troy-b', 'troy-c']);
  assert.equal(result.scope, 'global');
  assert.match(tty.text(), /\x1b\[\?1049l/, '結束時要離開替代畫面');
});

test('切換：取消第一個工具、挑選技能、改選目前專案', async () => {
  const tty = fakeTty();
  const keys = [KEY.space, KEY.enter, 'a', KEY.down, KEY.space, KEY.enter, KEY.down, KEY.enter, KEY.enter];
  const result = await drive(tty, keys, wizardCtx(tty));
  assert.equal(result.status, 'confirmed');
  assert.deepEqual(result.agents, ['codex', 'gemini']);
  assert.deepEqual(result.skills, ['troy-b']);
  assert.equal(result.scope, 'project');
});

test('至少選一項：全部取消後按 Enter 不會前進並顯示提示', async () => {
  const tty = fakeTty();
  const keys = [KEY.space, KEY.down, KEY.space, KEY.down, KEY.space, KEY.enter, KEY.ctrlC];
  const result = await drive(tty, keys, wizardCtx(tty));
  assert.equal(result.status, 'cancelled');
  assert.match(tty.text(), /至少要選一項工具/);
  assert.doesNotMatch(tty.text(), /第 2\/4 步/);
});

test('返回修改：第 4 步按 ← 回第 3 步，選項保留；返回動作回第 1 步仍保留', async () => {
  const tty = fakeTty();
  const keys = [KEY.space, KEY.enter, KEY.enter, KEY.enter, KEY.left, KEY.left, KEY.left, KEY.enter, KEY.enter, KEY.enter, KEY.down, KEY.enter];
  const promise = runInstallWizard(wizardCtx(tty));
  for (const key of keys) {
    tty.input.write(key);
    await new Promise((resolve) => setImmediate(resolve));
  }
  tty.input.write(KEY.ctrlC);
  const result = await promise;
  assert.equal(result.status, 'cancelled');
  const frames = tty.text().split('\x1b[H\x1b[2J');
  const step1 = frames.filter((f) => f.includes('第 1/4 步'));
  assert.ok(step1.filter((f) => f.includes('[ ] Claude Code')).length >= 2, '返回第 1 步後 Claude 仍是未勾選');
});

test('取消：在確認頁選「取消」回傳 cancelled', async () => {
  const tty = fakeTty();
  const keys = [KEY.enter, KEY.enter, KEY.enter, KEY.down, KEY.down, KEY.enter];
  const result = await drive(tty, keys, wizardCtx(tty));
  assert.equal(result.status, 'cancelled');
});

test('確認頁顯示逐工具項目計數與衝突清單', async () => {
  const tty = fakeTty();
  const planFor = () => [
    { kind: 'canonical', skill: 'troy-a', action: 'unchanged' },
    { kind: 'agent', agent: 'claude', skill: 'troy-a', action: 'skipped', reason: '已存在非 symlink 目錄（可加 --force 備份覆蓋）' },
    { kind: 'agent', agent: 'codex', skill: 'troy-a', action: 'linked', existed: false },
  ];
  await drive(tty, [KEY.enter, KEY.enter, KEY.enter, KEY.ctrlC], wizardCtx(tty, { planFor }));
  const confirm = tty.text().split('\x1b[H\x1b[2J').filter((f) => f.includes('第 4/4 步')).pop();
  assert.match(confirm, /共用層：新增 0、更新 0、相同略過 1、衝突略過 0/);
  assert.match(confirm, /Claude Code：新增 0、更新 0、相同略過 0、衝突略過 1/);
  assert.match(confirm, /Codex：新增 1/);
  assert.match(confirm, /有 1 項衝突/);
  assert.match(confirm, /沒有動它/);
});

test('tally / formatInstallSummary：預覽與結果文字', () => {
  const records = [
    { kind: 'canonical', skill: 'a', action: 'unchanged' },
    { kind: 'agent', agent: 'claude', skill: 'a', action: 'skipped', reason: '已存在非 symlink 目錄', path: '/x' },
  ];
  assert.equal(tally(records).claude.conflict, 1);
  assert.match(friendlyReason(records[1]), /沒有動它/);
  const info = { label: '全域' };
  const text = formatInstallSummary({ records, dryRun: false, agents: ['claude'], scopeInfo: info, mode: 'copy' }).join('\n');
  assert.match(text, /沒有寫入任何檔案/);
  assert.match(text, /rules install/);
  const preview = formatInstallSummary({ records, dryRun: true, agents: ['claude'], scopeInfo: info, mode: 'copy' }).join('\n');
  assert.match(preview, /【預覽】/);
});

// ---- 與真實 CLI 整合（非 TTY：保持原本的腳本行為，且不開選單）----

test('CLI 非互動：-y 安裝維持舊輸出且不開選單，--dry-run 只預覽', () => {
  const tmp = tmpDir('cli');
  try {
    const home = path.join(tmp, 'home');
    fs.mkdirSync(home, { recursive: true });
    const env = { ...process.env, HOME: home, USERPROFILE: home, TROY_MODE_OFFLINE: '1' };
    const out = execFileSync(process.execPath, [CLI, 'install', '--agents', 'claude', '--skills', 'troy-how', '-y'], { env, encoding: 'utf8' });
    assert.match(out, /\[copied\]/);
    assert.doesNotMatch(out, /第 1\/4 步/);
    assert.ok(fs.lstatSync(path.join(home, '.claude', 'skills', 'troy-how')).isSymbolicLink());
    const dry = execFileSync(process.execPath, [CLI, 'install', '--agents', 'claude', '--skills', 'troy-how', '-y', '--dry-run'], { env, encoding: 'utf8' });
    assert.match(dry, /\[dry-run\]/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
