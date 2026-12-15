#!/usr/bin/env node
// rules 同步的資料保護回歸測試。全部只碰暫存目錄，絕不讀寫真實的家目錄規則檔。
// 執行：node --test scripts/test-rules.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildBody,
  findBlock,
  listBackups,
  parseGlossary,
  resolveTargets,
  runRules,
  sha256,
} from '../lib/rules-sync.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RULES = fs.readFileSync(path.join(ROOT, 'rules', 'zh-TW.md'), 'utf8');
const OLD_RULES = RULES.replace('| 視頻 | 影片 |', '| 視頻 | 影片（舊版）|');
const CLI = path.join(ROOT, 'bin', 'cli.mjs');

let TMP;
let counter = 0;

before(() => {
  TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'troy-rules-test-')));
});
after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

function sandbox() {
  counter += 1;
  const dir = path.join(TMP, `case-${counter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function ctxFor(dir, extra = {}) {
  const logs = [];
  return {
    ctx: {
      env: {},
      homedir: path.join(dir, 'home'),
      cwd: dir,
      rulesText: RULES,
      log: (l) => logs.push(l),
      confirm: null,
      ...extra,
    },
    logs,
  };
}

function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}

async function rules(command, file, flags = {}, ctxExtra = {}, dir = path.dirname(file)) {
  const { ctx, logs } = ctxFor(dir, ctxExtra);
  const res = await runRules(command, { paths: [file], ...flags }, ctx);
  return { res, out: logs.join('\n') };
}

const APPLY = { apply: true, yes: true };
const read = (f) => fs.readFileSync(f);
const strayTemps = (dir) => fs.readdirSync(dir).filter((n) => n.includes('.troy-tmp-'));

describe('預覽預設不寫入', () => {
  it('不加 --apply：檔案、目錄都不變，也不產生備份', async () => {
    const dir = sandbox();
    const f = write(path.join(dir, 'AGENTS.md'), '# 我的規則\n');
    const before = read(f);
    const { res, out } = await rules('install', f);
    assert.equal(res.exitCode, 0);
    assert.match(out, /預覽/);
    assert.deepEqual(read(f), before);
    assert.deepEqual(fs.readdirSync(dir), ['AGENTS.md']);
  });

  it('不指定目標只能預覽；--apply 必須明確指定 --target 或 --path', async () => {
    const dir = sandbox();
    const { ctx } = ctxFor(dir);
    await assert.rejects(runRules('install', { apply: true, yes: true }, ctx), /明確指定/);
  });

  it('非互動環境 --apply 沒有 --yes 會拒絕，檔案不變', async () => {
    const dir = sandbox();
    const f = write(path.join(dir, 'CLAUDE.md'), 'hello\n');
    await assert.rejects(rules('install', f, { apply: true }), /--yes/);
    assert.equal(read(f).toString(), 'hello\n');
  });

  it('互動確認回答 N：不寫入', async () => {
    const dir = sandbox();
    const f = write(path.join(dir, 'CLAUDE.md'), 'hello\n');
    const { res } = await rules('install', f, { apply: true }, { confirm: async () => false });
    assert.equal(res.applied.length, 0);
    assert.equal(read(f).toString(), 'hello\n');
  });
});

describe('首次新增：只附加，原文位元組不變', () => {
  it('保留 BOM、CRLF、無結尾換行與非 UTF-8 位元組', async () => {
    const dir = sandbox();
    const original = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('# 規則\r\n- 第一條\r\n', 'utf8'),
      Buffer.from([0xff, 0xfe, 0x80]), // 非法 UTF-8
      Buffer.from('\r\n最後一行沒有換行', 'utf8'),
    ]);
    const f = write(path.join(dir, 'CLAUDE.md'), original);
    const { res } = await rules('install', f, APPLY);
    assert.equal(res.applied.length, 1);
    const after = read(f);
    assert.ok(after.subarray(0, original.length).equals(original), '原文前綴必須完全相同');
    const tail = after.subarray(original.length).toString('utf8');
    assert.match(tail, /^\r\n\r\n<!-- troy-mode:zh-TW begin/, '沿用檔案的 CRLF');
    assert.ok(!/[^\r]\n/.test(tail), '新增區塊內不應混入單獨的 LF');
  });

  it('檔案不存在（目錄存在）時建立；目錄不存在則跳過不建立', async () => {
    const dir = sandbox();
    const f = path.join(dir, 'new', 'AGENTS.md');
    const miss = await rules('install', f, APPLY, {}, dir);
    assert.equal(miss.res.applied.length, 0);
    assert.ok(!fs.existsSync(path.dirname(f)), '不得替使用者建立不存在的 Agent 目錄');
    fs.mkdirSync(path.dirname(f));
    const ok = await rules('install', f, APPLY, {}, dir);
    assert.equal(ok.res.applied.length, 1);
    assert.equal(findBlock(read(f)).kind, 'ok');
    assert.equal(listBackups(f).length, 0, '新檔沒有原檔可備份');
  });

  it('既有詞表：列出原文、預設擋下、不自動合併；同意後原文逐位元組保留', async () => {
    const dir = sandbox();
    const original = '# 規則\n- 不要用 視頻、質量、信息，改用影片、品質、資訊\n- 其他\n';
    const f = write(path.join(dir, 'CLAUDE.md'), original);
    const blocked = await rules('install', f, APPLY);
    assert.match(blocked.out, /疑似既有詞表/);
    assert.match(blocked.out, /L2: - 不要用 視頻/);
    assert.equal(blocked.res.applied.length, 0);
    assert.equal(blocked.res.exitCode, 2);
    assert.equal(read(f).toString(), original);

    const allowed = await rules('install', f, { ...APPLY, allowDuplicates: true });
    assert.equal(allowed.res.applied.length, 1);
    assert.ok(read(f).toString().startsWith(original), '既有詞表原封不動，沒有被合併或改寫');
    assert.equal(
      read(f).toString().split('不要用 視頻、質量、信息').length,
      2,
      '原文詞表只出現一次，沒被複製或刪除'
    );
  });

  it('沒有詞表的一般檔案不被誤擋', async () => {
    const dir = sandbox();
    const f = write(path.join(dir, 'CLAUDE.md'), '# 專案慣例\n回覆用繁體中文。\n');
    const { res } = await rules('install', f, APPLY);
    assert.equal(res.applied.length, 1);
  });
});

describe('備份與冪等', () => {
  it('寫入前備份原檔（位元組相同），重跑不再備份也不再改檔', async () => {
    const dir = sandbox();
    const original = Buffer.from('# 規則\n內容\n');
    const f = write(path.join(dir, 'AGENTS.md'), original);
    const first = await rules('install', f, APPLY);
    assert.equal(first.res.applied.length, 1);
    const backups = listBackups(f);
    assert.equal(backups.length, 1);
    assert.ok(read(backups[0]).equals(original));
    assert.ok(backups[0].includes(`${path.sep}.troy-mode-backups${path.sep}rules${path.sep}`));

    const written = read(f);
    const second = await rules('install', f, APPLY);
    assert.equal(second.res.applied.length, 0);
    assert.ok(read(f).equals(written), '重跑不改任何位元組');
    assert.equal(listBackups(f).length, 1, '重跑不產生新備份');
    const upd = await rules('update', f, APPLY);
    assert.equal(upd.res.applied.length, 0);
    assert.equal(listBackups(f).length, 1);
    assert.deepEqual(strayTemps(dir), []);
  });

  it('保留原檔權限（0600 不會被放寬）', async () => {
    const dir = sandbox();
    const f = write(path.join(dir, 'AGENTS.md'), 'x\n');
    fs.chmodSync(f, 0o600);
    await rules('install', f, APPLY);
    assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  });
});

describe('update：只替換完整唯一且未手改的區塊', () => {
  async function installedOld(dir, before = '# 前文\n', after = '') {
    const f = write(path.join(dir, 'CLAUDE.md'), before);
    const { ctx } = ctxFor(dir, { rulesText: OLD_RULES });
    await runRules('install', { paths: [f], ...APPLY }, ctx);
    if (after) fs.appendFileSync(f, after);
    return f;
  }

  it('區塊前後的位元組完全保留，只有區塊內容更新', async () => {
    const dir = sandbox();
    const f = await installedOld(dir, '# 前文\r\n中文\r\n', '\r\n## 使用者後來加的\r\n自己的規則\r\n');
    const before = read(f);
    const oldInfo = findBlock(before);
    assert.equal(oldInfo.kind, 'ok');
    const { res } = await rules('update', f, APPLY);
    assert.equal(res.applied.length, 1);
    const after = read(f);
    assert.ok(after.subarray(0, oldInfo.regionStart).equals(before.subarray(0, oldInfo.regionStart)));
    const newInfo = findBlock(after);
    assert.equal(newInfo.kind, 'ok');
    assert.ok(newInfo.intact);
    assert.ok(after.subarray(newInfo.regionEnd).equals(before.subarray(oldInfo.regionEnd)), '區塊後內容不變');
    assert.equal(newInfo.recordedHash, sha256(Buffer.from(buildBody(RULES))));
    assert.equal(listBackups(f).length, 2); // install 一次 + update 一次
  });

  it('編輯器把整檔改成 CRLF 後，指紋仍成立且更新維持 CRLF', async () => {
    const dir = sandbox();
    const f = await installedOld(dir);
    fs.writeFileSync(f, read(f).toString().replace(/\n/g, '\r\n'));
    const { res } = await rules('update', f, APPLY);
    assert.equal(res.applied.length, 1);
    assert.ok(!/[^\r]\n/.test(read(f).toString()), '更新後仍是純 CRLF');
  });

  it('使用者手改過區塊：跳過並保留，remove 也不碰', async () => {
    const dir = sandbox();
    const f = await installedOld(dir);
    fs.writeFileSync(f, read(f).toString().replace('影片（舊版）', '我自己改的詞'));
    const edited = read(f);
    for (const cmd of ['update', 'remove']) {
      const { res, out } = await rules(cmd, f, APPLY);
      assert.equal(res.applied.length, 0);
      assert.equal(res.exitCode, 2);
      assert.match(out, /指紋不符/);
      assert.ok(read(f).equals(edited));
    }
    assert.equal(listBackups(f).length, 1, '只有 install 當時的備份，跳過時不新增');
  });

  for (const [name, mutate] of [
    ['缺 end 標記', (s) => s.replace(/<!-- troy-mode:zh-TW end -->\r?\n?/, '')],
    ['缺 begin 標記', (s) => s.replace(/<!-- troy-mode:zh-TW begin[^\n]*\n/, '')],
    ['重複區塊', (s) => `${s}\n${s}`],
    ['end 在 begin 前', (s) => {
      const b = s.match(/<!-- troy-mode:zh-TW begin[^\n]*\n/)[0];
      const e = '<!-- troy-mode:zh-TW end -->';
      return s.replace(b, '__B__').replace(e, b.trim()).replace('__B__', e);
    }],
    ['標記被縮排或夾在行內', (s) => s.replace('<!-- troy-mode:zh-TW end -->', '  <!-- troy-mode:zh-TW end -->')],
    ['正文中引用標記字串', (s) => `${s}\n文件提到 troy-mode:zh-TW 標記\n`],
  ]) {
    it(`標記異常（${name}）：全部指令都跳過且檔案不變`, async () => {
      const dir = sandbox();
      const f = await installedOld(dir);
      fs.writeFileSync(f, mutate(read(f).toString()));
      const snapshot = read(f);
      for (const cmd of ['install', 'update', 'remove']) {
        const { res } = await rules(cmd, f, { ...APPLY, allowDuplicates: true });
        assert.equal(res.applied.length, 0, `${cmd} 不得寫入`);
        assert.ok(read(f).equals(snapshot), `${cmd} 不得改動檔案`);
      }
    });
  }
});

describe('remove：只移除管理區塊', () => {
  it('install 後 remove 還原為原始位元組（含使用者在區塊後新增的內容）', async () => {
    const dir = sandbox();
    const original = '# 規則\n第二行\n';
    const f = write(path.join(dir, 'CLAUDE.md'), original);
    await rules('install', f, APPLY);
    const removed = await rules('remove', f, APPLY);
    assert.equal(removed.res.applied.length, 1);
    assert.equal(read(f).toString(), original);

    await rules('install', f, APPLY);
    fs.appendFileSync(f, '## 後來加的\n保留\n');
    await rules('remove', f, APPLY);
    const left = read(f).toString();
    assert.ok(left.startsWith(original));
    assert.ok(left.includes('## 後來加的\n保留\n'));
    assert.ok(!left.includes('troy-mode:zh-TW'));
  });

  it('沒有管理區塊時不動檔案、不備份', async () => {
    const dir = sandbox();
    const f = write(path.join(dir, 'CLAUDE.md'), 'abc\n');
    const { res } = await rules('remove', f, APPLY);
    assert.equal(res.applied.length, 0);
    assert.equal(listBackups(f).length, 0);
  });
});

describe('符號連結', () => {
  it('預覽顯示解析路徑；未加 --follow-symlinks 不寫入，連結與目標都不變', async () => {
    const dir = sandbox();
    const real = write(path.join(dir, 'dotfiles', 'AGENTS.md'), '# dotfiles\n');
    const link = path.join(dir, 'link', 'AGENTS.md');
    fs.mkdirSync(path.dirname(link));
    fs.symlinkSync(real, link);
    const before = read(real);
    const { res, out } = await rules('install', link, APPLY);
    assert.match(out, new RegExp(`${link} → ${real}`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(res.applied.length, 0);
    assert.equal(res.exitCode, 2);
    assert.ok(read(real).equals(before));
    assert.ok(fs.lstatSync(link).isSymbolicLink());
  });

  it('同意後寫入真實檔案並保留符號連結本身', async () => {
    const dir = sandbox();
    const real = write(path.join(dir, 'dotfiles', 'AGENTS.md'), '# dotfiles\n');
    const link = path.join(dir, 'link', 'AGENTS.md');
    fs.mkdirSync(path.dirname(link));
    fs.symlinkSync(real, link);
    const { res } = await rules('install', link, { ...APPLY, followSymlinks: true });
    assert.equal(res.applied.length, 1);
    assert.ok(fs.lstatSync(link).isSymbolicLink(), '連結仍是連結');
    assert.equal(findBlock(read(real)).kind, 'ok');
    assert.equal(listBackups(real).length, 1, '備份放在真實檔案旁');
  });

  it('所在目錄是符號連結同樣需要明確同意', async () => {
    const dir = sandbox();
    const realDir = path.join(dir, 'real-dir');
    write(path.join(realDir, 'CLAUDE.md'), 'x\n');
    const linkDir = path.join(dir, 'claude');
    fs.symlinkSync(realDir, linkDir);
    const { res } = await rules('install', path.join(linkDir, 'CLAUDE.md'), APPLY);
    assert.equal(res.applied.length, 0);
    assert.equal(read(path.join(realDir, 'CLAUDE.md')).toString(), 'x\n');
  });

  it('失效連結與循環連結：跳過且不建立目標', async () => {
    const dir = sandbox();
    const dangling = path.join(dir, 'dangling.md');
    fs.symlinkSync(path.join(dir, 'nope.md'), dangling);
    const r1 = await rules('install', dangling, { ...APPLY, followSymlinks: true });
    assert.equal(r1.res.applied.length, 0);
    assert.ok(!fs.existsSync(path.join(dir, 'nope.md')));
    const a = path.join(dir, 'a.md');
    const b = path.join(dir, 'b.md');
    fs.symlinkSync(b, a);
    fs.symlinkSync(a, b);
    const r2 = await rules('install', a, { ...APPLY, followSymlinks: true });
    assert.equal(r2.res.applied.length, 0);
  });

  it('兩個目標指向同一實體檔案只處理一次', async () => {
    const dir = sandbox();
    const real = write(path.join(dir, 'shared.md'), '# s\n');
    const link = path.join(dir, 'other.md');
    fs.symlinkSync(real, link);
    const { ctx } = ctxFor(dir);
    const res = await runRules('install', { paths: [real, link], ...APPLY, followSymlinks: true }, ctx);
    assert.equal(res.applied.length, 1);
    assert.equal((read(real).toString().match(/begin sha256/g) || []).length, 1);
  });
});

describe('預覽後變動、中斷與異常', () => {
  it('確認期間檔案被改：預覽快照失效，跳過且保留使用者的新內容', async () => {
    const dir = sandbox();
    const f = write(path.join(dir, 'CLAUDE.md'), '# v1\n');
    const edited = '# v1\n使用者在確認期間新增的重要內容\n';
    const { res, out } = await rules('install', f, { apply: true }, {
      confirm: async () => {
        fs.writeFileSync(f, edited);
        return true;
      },
    });
    assert.equal(res.applied.length, 0);
    assert.match(out, /快照失效/);
    assert.equal(read(f).toString(), edited);
    assert.deepEqual(strayTemps(dir), []);
  });

  it('--snapshot 與預覽不符：整批中止', async () => {
    const dir = sandbox();
    const f = write(path.join(dir, 'CLAUDE.md'), '# v1\n');
    const preview = await rules('install', f);
    const id = preview.res.snapshot.slice(0, 16);
    fs.appendFileSync(f, '新增\n');
    const after = read(f);
    const { res, out } = await rules('install', f, { ...APPLY, snapshot: id });
    assert.equal(res.applied.length, 0);
    assert.equal(res.exitCode, 2);
    assert.match(out, /預覽快照不符/);
    assert.ok(read(f).equals(after));
    // 正確的快照則可套用
    const good = await rules('install', f, { ...APPLY, snapshot: (await rules('install', f)).res.snapshot.slice(0, 16) });
    assert.equal(good.res.applied.length, 1);
  });

  it('暫存檔寫完、rename 之前檔案被改：跳過、清掉暫存檔、新內容保留', async () => {
    const dir = sandbox();
    const f = write(path.join(dir, 'CLAUDE.md'), '# v1\n');
    const edited = '# v1\n另一個程序剛寫入\n';
    const { res, out } = await rules('install', f, APPLY, {
      hooks: { afterTempWrite: () => fs.writeFileSync(f, edited) },
    });
    assert.equal(res.applied.length, 0);
    assert.match(out, /已變更/);
    assert.equal(read(f).toString(), edited);
    assert.deepEqual(strayTemps(dir), []);
  });

  it('寫入中途中斷（拋例外）：原檔完好、暫存檔清除、備份保留、回報失敗', async () => {
    const dir = sandbox();
    const original = '# 重要原文\n';
    const f = write(path.join(dir, 'CLAUDE.md'), original);
    const { res, out } = await rules('install', f, APPLY, {
      hooks: {
        afterTempWrite: () => {
          throw new Error('模擬斷電');
        },
      },
    });
    assert.equal(res.failed.length, 1);
    assert.equal(res.exitCode, 1);
    assert.match(out, /模擬斷電/);
    assert.equal(read(f).toString(), original);
    assert.deepEqual(strayTemps(dir), []);
    assert.equal(listBackups(f).length, 1);
    assert.equal(read(listBackups(f)[0]).toString(), original);
  });

  it('硬連結、資料夾、無權限目標：跳過不動', async () => {
    const dir = sandbox();
    const a = write(path.join(dir, 'a.md'), 'x\n');
    const b = path.join(dir, 'b.md');
    fs.linkSync(a, b);
    const hard = await rules('install', a, APPLY);
    assert.equal(hard.res.applied.length, 0);
    assert.match(hard.out, /硬連結/);
    assert.equal(read(b).toString(), 'x\n');

    const asDir = path.join(dir, 'dir.md');
    fs.mkdirSync(asDir);
    const d = await rules('install', asDir, APPLY);
    assert.equal(d.res.applied.length, 0);
    assert.ok(fs.statSync(asDir).isDirectory());

    if (process.getuid && process.getuid() !== 0) {
      const ro = write(path.join(dir, 'ro.md'), 'ro\n');
      fs.chmodSync(ro, 0o444);
      const r = await rules('install', ro, APPLY);
      assert.equal(r.res.applied.length, 0);
      assert.equal(read(ro).toString(), 'ro\n');
    }
  });
});

describe('restore', () => {
  it('還原為備份內容，且還原前先另存目前內容', async () => {
    const dir = sandbox();
    const original = '# 原始\n';
    const f = write(path.join(dir, 'CLAUDE.md'), original);
    await rules('install', f, APPLY);
    const current = read(f);
    const preview = await rules('restore', f);
    assert.equal(preview.res.applied.length, 0);
    assert.ok(read(f).equals(current), 'restore 預設也只預覽');
    const { res } = await rules('restore', f, APPLY);
    assert.equal(res.applied.length, 1);
    assert.equal(read(f).toString(), original);
    const backups = listBackups(f);
    assert.ok(backups.some((b) => read(b).equals(current)), '還原前的內容仍可找回');
  });

  it('沒有備份時跳過', async () => {
    const dir = sandbox();
    const f = write(path.join(dir, 'CLAUDE.md'), 'x\n');
    const { res } = await rules('restore', f, APPLY);
    assert.equal(res.applied.length, 0);
    assert.equal(read(f).toString(), 'x\n');
  });
});

describe('目標路徑解析與詞表來源', () => {
  it('預設路徑、CODEX_HOME、CLAUDE_CONFIG_DIR、agy 別名、~ 展開', () => {
    const home = path.join(TMP, 'h');
    const base = { homedir: home, cwd: TMP };
    const def = resolveTargets({}, { ...base, env: {} });
    assert.equal(def.implicit, true);
    assert.deepEqual(
      def.targets.map((t) => t.path),
      [
        path.join(home, '.codex', 'AGENTS.md'),
        path.join(home, '.claude', 'CLAUDE.md'),
        path.join(home, '.gemini', 'GEMINI.md'),
      ]
    );
    const env = resolveTargets(
      { targets: ['codex', 'claude', 'gemini'] },
      { ...base, env: { CODEX_HOME: '/x/codex', CLAUDE_CONFIG_DIR: '/x/claude' } }
    );
    assert.deepEqual(
      env.targets.map((t) => `${t.label}:${t.path}`),
      ['codex:/x/codex/AGENTS.md', 'claude:/x/claude/CLAUDE.md', `agy:${path.join(home, '.gemini', 'GEMINI.md')}`]
    );
    const p = resolveTargets({ paths: ['~/r.md', 'rel.md'] }, { ...base, env: {} });
    assert.deepEqual(p.targets.map((t) => t.path), [path.join(home, 'r.md'), path.join(TMP, 'rel.md')]);
    assert.throws(() => resolveTargets({ targets: ['orca'] }, { ...base, env: {} }), /Orca/);
  });

  it('rules/zh-TW.md 含規格要求的全部詞彙', () => {
    const pairs = [
      ['視頻', '影片'], ['質量', '品質'], ['信息', '資訊'], ['網絡', '網路'], ['大概率', '可能是'],
      ['軟件', '軟體'], ['數據庫', '資料庫'], ['服務器', '伺服器'], ['屏幕', '螢幕'], ['默認', '預設'],
      ['支持功能', '支援'], ['反饋', '回饋'], ['溝通下', '跟你確認'], ['落地', '執行'], ['性價比', 'CP值'],
      ['移動端', '行動裝置'], ['智能', '智慧'], ['小夥伴', '夥伴'],
    ];
    const g = parseGlossary(RULES);
    for (const [from, to] of pairs) {
      assert.ok(g.src.has(from), `缺少來源詞 ${from}`);
      assert.ok(RULES.includes(to), `缺少目標詞 ${to}`);
    }
    for (const w of ['哈', '好噠', '是滴', '一部影片', '一支手機', '一則貼文', '大家', '實作']) {
      assert.ok(RULES.includes(w), `缺少 ${w}`);
    }
    assert.match(RULES, /依語境/);
    assert.match(RULES, /引文/);
  });
});

describe('CLI 端到端（假 HOME，不碰真實規則檔）', () => {
  function cli(args, home, extraEnv = {}) {
    const env = { ...process.env, HOME: home, USERPROFILE: home, ...extraEnv };
    delete env.CODEX_HOME;
    delete env.CLAUDE_CONFIG_DIR;
    Object.assign(env, extraEnv);
    return spawnSync(process.execPath, [CLI, 'rules', ...args], { env, encoding: 'utf8', cwd: home });
  }

  it('預設預覽不寫入；--apply 無 --yes 在非互動環境被拒；--apply --yes 才寫入', () => {
    const home = path.join(sandbox(), 'home');
    const claude = write(path.join(home, '.claude', 'CLAUDE.md'), '# mine\n');
    fs.mkdirSync(path.join(home, '.codex'));

    const pre = cli(['install'], home);
    assert.equal(pre.status, 0, pre.stderr);
    assert.match(pre.stdout, /預覽/);
    assert.equal(read(claude).toString(), '# mine\n');
    assert.ok(!fs.existsSync(path.join(home, '.codex', 'AGENTS.md')));

    const noTarget = cli(['install', '--apply', '--yes'], home);
    assert.notEqual(noTarget.status, 0);
    assert.match(noTarget.stderr, /明確指定/);

    const noYes = cli(['install', '--target', 'claude', '--apply'], home);
    assert.notEqual(noYes.status, 0);
    assert.equal(read(claude).toString(), '# mine\n');

    const ok = cli(['install', '--target', 'claude,codex', '--apply', '--yes'], home);
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);
    assert.equal(findBlock(read(claude)).kind, 'ok');
    assert.equal(findBlock(read(path.join(home, '.codex', 'AGENTS.md'))).kind, 'ok');
    assert.ok(!fs.existsSync(path.join(home, '.gemini')), '沒選 agy 就不碰');

    const again = cli(['install', '--target', 'claude,codex', '--apply', '--yes'], home);
    assert.equal(again.status, 0);
    assert.match(again.stdout, /無需變更/);

    const st = cli(['status', '--target', 'claude'], home);
    assert.match(st.stdout, /管理區塊已是最新/);
  });

  it('CODEX_HOME / CLAUDE_CONFIG_DIR 指向暫存目錄時改寫該處', () => {
    const base = sandbox();
    const home = path.join(base, 'home');
    fs.mkdirSync(home);
    const ch = path.join(base, 'codex-home');
    const cc = path.join(base, 'claude-conf');
    fs.mkdirSync(ch);
    fs.mkdirSync(cc);
    const r = cli(['install', '--target', 'codex,claude', '--apply', '--yes'], home, {
      CODEX_HOME: ch,
      CLAUDE_CONFIG_DIR: cc,
    });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.ok(fs.existsSync(path.join(ch, 'AGENTS.md')));
    assert.ok(fs.existsSync(path.join(cc, 'CLAUDE.md')));
    assert.ok(!fs.existsSync(path.join(home, '.codex')));
    assert.ok(!fs.existsSync(path.join(home, '.claude')));
  });

  it('Orca 不是獨立目標', () => {
    const home = sandbox();
    const r = cli(['install', '--target', 'orca'], home);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Orca/);
  });
});

describe('troy-unslop 共用詞表副本', () => {
  it('skills/troy-unslop/assets/zh-TW.md 與 rules/zh-TW.md 位元組相同', () => {
    const copy = path.join(ROOT, 'skills', 'troy-unslop', 'assets', 'zh-TW.md');
    assert.ok(fs.existsSync(copy), '請執行 npm run sync:rules');
    assert.ok(fs.readFileSync(copy).equals(fs.readFileSync(path.join(ROOT, 'rules', 'zh-TW.md'))));
  });
});
