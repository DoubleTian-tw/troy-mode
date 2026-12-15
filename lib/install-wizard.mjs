import path from 'node:path';
import {
  AGENT_LABELS,
  SHARED_LABEL,
  conflictsOf,
  formatCounts,
  friendlyReason,
  realTarget,
  tally,
} from './install-plan.mjs';
import { createSession, displayWidth, truncate } from './tui.mjs';

// 互動安裝選單（四步）：1 選工具 → 2 選技能 → 3 選範圍 → 4 確認。
// 這個模組只負責「問答與預覽」，不寫入任何檔案；
// 實際安裝由呼叫端依回傳的選擇執行，所以取消與 dry-run 都不會有副作用。

const STEP_TOTAL = 4;
const MODE_LABELS = { copy: '複製（copy）', link: '符號連結（link）' };

// 路徑太長時保留尾端（真正重要的部分），前面用「…」代替
function fitPath(text, maxWidth) {
  if (displayWidth(text) <= maxWidth) return text;
  const chars = Array.from(text);
  let width = 1;
  let tail = '';
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const w = displayWidth(chars[i]);
    if (width + w > maxWidth) break;
    tail = chars[i] + tail;
    width += w;
  }
  return `…${tail}`;
}

// 真實寫入位置（單行）；redirected 表示設定路徑經過符號連結轉址
function realPathLine(nominal, maxWidth) {
  const real = realTarget(nominal);
  return { text: `    ${fitPath(real, maxWidth - 4)}`, redirected: real !== path.resolve(nominal) };
}

// 把按鍵提示依視窗寬度折成多行，避免右側被截掉
function hintLines(session, segments, cols) {
  const lines = [];
  let current = '';
  for (const segment of segments) {
    const next = current ? `${current}　${segment}` : segment;
    if (current && displayWidth(next) > cols - 2) {
      lines.push(current);
      current = segment;
    } else {
      current = next;
    }
  }
  if (current) lines.push(current);
  return lines.map((line) => session.style.dim(line));
}

function titleLine(session, step, name) {
  return session.style.bold(`Troy Mode 安裝　第 ${step}/${STEP_TOTAL} 步：${name}`);
}

/**
 * 通用清單畫面：multi 為複選（空白鍵切換），single 為單選（移動即選取）。
 * 清單超過可視高度時會捲動，並顯示上下還有幾項。
 */
async function listScreen(session, cfg) {
  const { items, selected, multi, step, name, intro = [], canBack, describe, minMessage } = cfg;
  let cursor = Math.max(0, cfg.initialIndex ?? 0);
  let offset = 0;
  let message = '';

  for (;;) {
    const { rows, cols } = session.size();
    const hints = hintLines(
      session,
      [
        '↑↓ 移動',
        ...(multi ? ['空白鍵 選取／取消', 'a 全選／全不選'] : []),
        'Enter 確認',
        ...(canBack ? ['← 上一步'] : []),
        'Esc 取消',
      ],
      cols
    );
    const overhead = 9 + hints.length + intro.length;
    const viewport = Math.min(items.length, Math.max(3, rows - overhead));
    if (cursor < offset) offset = cursor;
    if (cursor >= offset + viewport) offset = cursor - viewport + 1;
    offset = Math.max(0, Math.min(offset, items.length - viewport));

    const above = offset;
    const below = items.length - (offset + viewport);
    const lines = [titleLine(session, step, name), '', ...intro];
    lines.push(above > 0 ? session.style.dim(`  ↑ 上面還有 ${above} 項`) : '');
    for (let i = offset; i < offset + viewport; i += 1) {
      const item = items[i];
      const checked = multi ? selected.has(item.value) : selected.value === item.value;
      const box = multi ? (checked ? '[x]' : '[ ]') : checked ? '(*)' : '( )';
      const pointer = i === cursor ? '>' : ' ';
      const text = `${pointer} ${box} ${item.label}${item.hint ? `　${item.hint}` : ''}`;
      lines.push(i === cursor ? session.style.cyan(text) : checked ? session.style.green(text) : text);
    }
    lines.push(below > 0 ? session.style.dim(`  ↓ 下面還有 ${below} 項`) : '');
    lines.push('');
    if (multi) {
      lines.push(`已選 ${selected.size} / ${items.length} 項${message ? `　${session.style.yellow(message)}` : ''}`);
    } else if (message) {
      lines.push(session.style.yellow(message));
    } else {
      lines.push('');
    }
    lines.push(describe ? session.style.dim(`  ${describe(items[cursor]) || ''}`) : '');
    lines.push('');
    lines.push(...hints);
    session.render(lines);

    const key = await session.nextKey();
    message = '';
    switch (key) {
      case 'resize':
        break;
      case 'cancel':
        return 'cancel';
      case 'back':
        if (canBack) return 'back';
        break;
      case 'up':
        cursor = (cursor - 1 + items.length) % items.length;
        if (!multi) selected.value = items[cursor].value;
        break;
      case 'down':
        cursor = (cursor + 1) % items.length;
        if (!multi) selected.value = items[cursor].value;
        break;
      case 'pageup':
        cursor = Math.max(0, cursor - viewport);
        if (!multi) selected.value = items[cursor].value;
        break;
      case 'pagedown':
        cursor = Math.min(items.length - 1, cursor + viewport);
        if (!multi) selected.value = items[cursor].value;
        break;
      case 'home':
        cursor = 0;
        if (!multi) selected.value = items[cursor].value;
        break;
      case 'end':
        cursor = items.length - 1;
        if (!multi) selected.value = items[cursor].value;
        break;
      case 'space':
        if (multi) {
          const value = items[cursor].value;
          if (selected.has(value)) selected.delete(value);
          else selected.add(value);
        } else {
          selected.value = items[cursor].value;
        }
        break;
      case 'all':
        if (multi) {
          if (selected.size === items.length) selected.clear();
          else for (const item of items) selected.add(item.value);
        }
        break;
      case 'enter':
        if (multi && selected.size === 0) {
          message = minMessage;
          break;
        }
        return 'next';
      default:
        break;
    }
  }
}

function confirmLines(ctx, session, sel, records, actions, cursor) {
  const { cols, rows } = session.size();
  const info = ctx.scopeInfo(sel.scope);
  const agents = ctx.agents.filter((agent) => sel.agents.has(agent));
  const counts = tally(records);
  const emptyCounts = { new: 0, update: 0, same: 0, conflict: 0 };

  const head = [
    titleLine(session, 4, '確認'),
    '',
    `範圍：${info.label}　方式：${MODE_LABELS[ctx.mode] || ctx.mode}${ctx.dryRun ? '　' + session.style.yellow('【dry-run：只預覽，不會寫入】') : ''}`,
    `工具：${agents.map((agent) => AGENT_LABELS[agent]).join('、')}　技能：${sel.skills.size} 個（共 ${ctx.skills.length} 個）`,
  ];
  if (info.warning) head.push(session.style.yellow(`注意：${info.warning}`));
  head.push('', '實際會寫入的位置與項目數：');

  const targets = [{ key: 'shared', label: SHARED_LABEL, nominal: info.canonicalDir }];
  for (const agent of agents) targets.push({ key: agent, label: AGENT_LABELS[agent], nominal: info.agentDirs[agent] });
  const rowsOf = (withPaths) => {
    const out = [];
    let redirected = false;
    for (const target of targets) {
      out.push(`  ${session.style.bold(target.label)}：${formatCounts(counts[target.key] || emptyCounts)}`);
      if (withPaths) {
        const line = realPathLine(target.nominal, cols - 2);
        redirected ||= line.redirected;
        out.push(session.style.dim(line.text));
      }
    }
    if (redirected) out.push(session.style.dim('  註：部分設定路徑經符號連結轉址，上列為實際寫入的位置。'));
    return out;
  };

  const overwritten = records.filter((r) => r.kind === 'canonical' && r.action === 'updated').map((r) => r.skill);
  const notes = overwritten.length > 0
    ? ['', `共用層有 ${overwritten.length} 項內容與新版不同，會以新版覆蓋：${overwritten.join('、')}`]
    : [];

  const foot = [''];
  actions.forEach((action, i) => {
    const text = `${i === cursor ? '>' : ' '} ${action.label}`;
    foot.push(i === cursor ? session.style.cyan(text) : text);
  });
  foot.push('', ...hintLines(session, ['↑↓ 選擇', 'Enter 執行', '← 上一步', 'Esc 取消（不寫入任何檔案）'], cols));

  // 空間不夠時依序縮減：覆蓋清單 → 空行與註解 → 路徑行；動作、衝突明細與按鍵提示盡量保留
  const conflicts = conflictsOf(records);
  const wantConflictLines = conflicts.length > 0 ? 1 + Math.min(conflicts.length, 3) : 0;
  const attempts = [
    { tight: false, paths: true, extra: true },
    { tight: false, paths: true, extra: false },
    { tight: true, paths: true, extra: false },
    { tight: true, paths: false, extra: false },
  ];
  let layout;
  for (const attempt of attempts) {
    layout = {
      ...attempt,
      head: attempt.tight ? head.filter((line) => line !== '') : head,
      rowLines: rowsOf(attempt.paths).filter((line) => !(attempt.tight && line.includes('註：'))),
      extra: attempt.extra ? notes : [],
      foot: attempt.tight ? foot.filter((line) => line !== '') : foot,
    };
    const used = layout.head.length + layout.rowLines.length + layout.extra.length + layout.foot.length;
    if (used + (layout.tight ? 0 : 1) + wantConflictLines <= rows) break;
  }

  let conflictLines = [];
  if (conflicts.length > 0) {
    const used = layout.head.length + layout.rowLines.length + layout.extra.length + layout.foot.length;
    const room = rows - used - 1;
    const title = session.style.yellow(`有 ${conflicts.length} 項衝突，這些不會被寫入：`);
    if (room >= 2) {
      const shown = conflicts.slice(0, room - 1 - (conflicts.length > room - 1 ? 1 : 0));
      conflictLines = [title];
      for (const record of shown) {
        const owner = record.kind === 'canonical' ? SHARED_LABEL : AGENT_LABELS[record.agent];
        conflictLines.push(`  - ${owner}／${record.skill}：${friendlyReason(record)}`);
      }
      if (conflicts.length > shown.length) conflictLines.push(`  …另有 ${conflicts.length - shown.length} 項`);
      if (!layout.tight) conflictLines.unshift('');
    } else if (room >= 1) {
      conflictLines = [title];
    }
  }

  return [...layout.head, ...layout.rowLines, ...layout.extra, ...conflictLines, ...layout.foot].map((line) =>
    truncate(line, cols - 1)
  );
}

async function confirmScreen(ctx, session, sel) {
  const records = ctx.planFor({ scope: sel.scope, agents: ctx.agents.filter((a) => sel.agents.has(a)), skills: ctx.skills.filter((s) => sel.skills.has(s)) });
  const counts = tally(records);
  const writes = Object.values(counts).reduce((sum, c) => sum + c.new + c.update, 0);
  const goLabel = ctx.dryRun
    ? '完成預覽（dry-run，不寫入）'
    : writes > 0
      ? `開始安裝（將寫入 ${writes} 項）`
      : '結束（內容都已相同，不需要寫入）';
  const actions = [
    { value: 'go', label: goLabel },
    { value: 'edit', label: '返回修改（回到第 1 步，保留目前的選項）' },
    { value: 'cancel', label: '取消（不寫入任何檔案）' },
  ];
  let cursor = 0;
  for (;;) {
    session.render(confirmLines(ctx, session, sel, records, actions, cursor));
    const key = await session.nextKey();
    if (key === 'cancel') return { result: 'cancel', records };
    if (key === 'back') return { result: 'back', records };
    if (key === 'up') cursor = (cursor - 1 + actions.length) % actions.length;
    else if (key === 'down') cursor = (cursor + 1) % actions.length;
    else if (key === 'enter' || key === 'space') {
      const action = actions[cursor].value;
      return { result: action === 'go' ? 'go' : action === 'edit' ? 'edit' : 'cancel', records };
    }
  }
}

/**
 * 執行四步互動選單。回傳：
 *   { status: 'cancelled' }
 *   { status: 'confirmed', agents, skills, scope, records }（records 為預覽用的計畫）
 */
export async function runInstallWizard(ctx) {
  const session = createSession({ input: ctx.input, output: ctx.output, env: ctx.env });
  const sel = {
    agents: new Set(ctx.initial.agents),
    skills: new Set(ctx.initial.skills),
    scope: ctx.initial.scope,
  };
  const scopeChoice = { value: sel.scope };

  const toolItems = ctx.agents.map((agent) => ({ value: agent, label: AGENT_LABELS[agent] }));
  const skillItems = ctx.skills.map((skill) => ({ value: skill, label: skill }));
  const scopeItems = ['global', 'project'].map((scope) => {
    const info = ctx.scopeInfo(scope);
    return { value: scope, label: info.label, hint: info.hint, root: info.root };
  });

  session.start();
  try {
    let step = 1;
    for (;;) {
      let result;
      if (step === 1) {
        result = await listScreen(session, {
          step,
          name: '選擇要安裝的工具',
          intro: ['預設已全選。取消勾選你不使用的工具。', ''],
          items: toolItems,
          selected: sel.agents,
          multi: true,
          canBack: false,
          minMessage: '至少要選一項工具',
        });
      } else if (step === 2) {
        result = await listScreen(session, {
          step,
          name: '選擇要安裝的技能',
          intro: [`預設已全選（共 ${ctx.skills.length} 個）。`, ''],
          items: skillItems,
          selected: sel.skills,
          multi: true,
          canBack: true,
          describe: (item) => ctx.describeSkill(item.value),
          minMessage: '至少要選一項技能',
        });
      } else if (step === 3) {
        scopeChoice.value = sel.scope;
        result = await listScreen(session, {
          step,
          name: '選擇安裝範圍',
          intro: ['全域：所有專案都能用。目前專案：只裝在現在所在的資料夾。', ''],
          items: scopeItems,
          describe: (item) => `位置：${realTarget(item.root)}`,
          selected: scopeChoice,
          multi: false,
          canBack: true,
          initialIndex: scopeItems.findIndex((item) => item.value === sel.scope),
        });
        sel.scope = scopeChoice.value;
      } else {
        const confirmed = await confirmScreen(ctx, session, sel);
        if (confirmed.result === 'cancel') return { status: 'cancelled' };
        if (confirmed.result === 'go') {
          return {
            status: 'confirmed',
            agents: ctx.agents.filter((agent) => sel.agents.has(agent)),
            skills: ctx.skills.filter((skill) => sel.skills.has(skill)),
            scope: sel.scope,
            records: confirmed.records,
          };
        }
        step = confirmed.result === 'edit' ? 1 : 3;
        continue;
      }
      if (result === 'cancel') return { status: 'cancelled' };
      step = result === 'back' ? Math.max(1, step - 1) : step + 1;
    }
  } finally {
    session.stop();
  }
}

/** 安裝完成（或預覽）後，用台灣白話整理結果與下一步。 */
export function formatInstallSummary({ records, dryRun, agents, scopeInfo, mode }) {
  const counts = tally(records);
  const written = Object.values(counts).reduce((sum, c) => sum + c.new + c.update, 0);
  const conflicts = conflictsOf(records);
  const lines = [];

  if (dryRun) {
    lines.push('【預覽】這次沒有寫入任何檔案。確認沒問題後，拿掉 --dry-run 再執行一次就會實際安裝。');
  } else if (written > 0) {
    lines.push(`安裝完成，共寫入 ${written} 項。`);
  } else if (conflicts.length > 0) {
    lines.push('沒有寫入任何檔案：能安裝的項目都已經是相同內容，其餘有衝突。');
  } else {
    lines.push('所有項目都已經是相同內容，沒有寫入任何檔案。');
  }

  lines.push('', `範圍：${scopeInfo.label}　方式：${MODE_LABELS[mode] || mode}`);
  const targets = [{ key: 'shared', label: SHARED_LABEL }, ...agents.map((a) => ({ key: a, label: AGENT_LABELS[a] }))];
  for (const target of targets) {
    if (counts[target.key]) lines.push(`  ${target.label}：${formatCounts(counts[target.key])}`);
  }

  if (conflicts.length > 0) {
    lines.push('', `有 ${conflicts.length} 項衝突，這些沒有動到你原本的檔案：`);
    for (const record of conflicts.slice(0, 10)) {
      const owner = record.kind === 'canonical' ? SHARED_LABEL : AGENT_LABELS[record.agent];
      lines.push(`  - ${owner}／${record.skill}：${friendlyReason(record)}`);
      if (record.path) lines.push(`      ${record.path}`);
    }
    if (conflicts.length > 10) lines.push(`  …另有 ${conflicts.length - 10} 項`);
    lines.push('想用新版取代它們，可以加上 --force 重跑，舊資料夾會先備份到 .troy-mode-backups。');
  }

  const tips = [];
  if (!dryRun && written > 0) tips.push('開啟新的對話，技能才會載入。');
  if (!dryRun) tips.push('查看目前狀態：npx troy-mode status');
  if (tips.length > 0) lines.push('', '接下來：', ...tips.map((tip) => `  - ${tip}`));
  lines.push('', '台灣用語規則是另外的功能，這次沒有動到；想要的話可先預覽：npx troy-mode rules install');
  return lines;
}
