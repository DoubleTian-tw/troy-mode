# Troy Mode

Troy Mode 是一組給 **Claude Code、Codex 和 Gemini／Antigravity** 使用的技能。你可以用它釐清還沒想清楚的需求、讀懂陌生的程式碼，或查出一段設計當初為什麼這樣做。

## 快速開始

在終端機執行，會開啟互動選單。

```bash
npx troy-mode
```

選單分四步：選工具、選技能、選安裝範圍（全域或目前專案），最後確認實際會寫入的位置與各工具的項目數。工具和技能預設全選；用 ↑↓ 移動、空白鍵切換、Enter 確認、← 回上一步、Esc 取消。內容相同的項目會略過，遇到你自己的同名資料夾會列為衝突並保留原樣。取消不會寫入任何檔案；想先看會發生什麼，加上 `--dry-run`。

安裝後，在助理的新對話開啟 `troy-mode`，例如用 `/troy-mode` 或 `$troy-mode`。接著試著問：

> 我想在網站加一個收藏功能。先問我幾個問題，把需求釐清後再開始寫程式。

你可以先和助理確認誰會用這個功能、要收藏什麼，以及第一版要做到哪裡。

### 選用：讓日常回覆使用台灣用語

希望助理平常聊天或解釋技術時也使用台灣用語，可以另外啟用這組規則。先預覽會變更哪些檔案。

```bash
npx troy-mode rules install
```

看過預覽後，再選擇要套用的工具。下面以 Codex 為例。

```bash
npx troy-mode rules install --target codex --apply
```

首次套用會在全域規則檔末尾加上一段由 Troy Mode 管理的規則，保留既有內容。檔案路徑、更新和移除指令見下方的「台灣用語規則設定」。

## 我想做什麼？

| 你遇到的情境 | 可以用 |
|---|---|
| 我有個功能想法，想先把需求問清楚 | `troy-grilling` |
| 我想知道按下這個按鈕後，程式跑到哪裡 | `troy-how` |
| 我想查這段程式當初為什麼這樣寫 | `troy-why` |
| 我準備改一段共用程式，想知道會影響哪些地方 | `troy-blast-radius` |
| 剛才的技術解說太難懂，想看白話版 | `troy-wait-what` |
| 我寫好了文件或 PR 說明，想刪掉空泛的句子 | `troy-unslop` |

不確定從哪個開始時，用 `troy-mode` 說明你想完成的事，就能找到對應技能。

## 安裝與更新指令

| 想做的事 | 指令 |
|---|---|
| 只裝到目前專案 | `npx troy-mode install --scope project -y` |
| 只裝指定技能 | `npx troy-mode install --skills troy-how,troy-why -y` |
| 查看已安裝的技能與狀態 | `npx troy-mode@latest status` |
| 比較本機與 npm 的版本 | `npx troy-mode@latest check` |
| 沿用上次的安裝設定更新 | `npx troy-mode@latest update` |
| 移除 Troy Mode 管理的技能 | `npx troy-mode uninstall` |

<details class="orca-details">
<summary>其他安裝方式與參數</summary>

**Vercel Skills CLI**

    # 安裝整組
    npx skills add DoubleTian-tw/troy-mode -g

    # 只裝單一 skill
    npx skills add DoubleTian-tw/troy-mode@troy-why -g

**Claude Code Plugin**

    /plugin marketplace add DoubleTian-tw/troy-mode
    /plugin install troy-mode

**Antigravity Plugin**

    agy plugin install https://github.com/DoubleTian-tw/troy-mode

進階安裝參數如下。

- `--scope <global|project>`：安裝範圍（預設 `global`）
- `--agents <list>`：`claude,codex,gemini` 逗號分隔（預設全部）
- `--skills <list>`：指定要處理的 skill（預設全部 15 個）
- `--mode <copy|link>`：`copy` 複製實體檔案（預設）；`link` 連回本機 repo 供開發同步
- `--force`：遇到同名非 symlink 目錄時先備份再覆蓋
- `--offline`：略過 npm 線上版本檢查
- `--json`：以 JSON 格式輸出 `check` 結果
- `--dry-run`：只預覽動作，不寫入檔案（互動選單也適用）
- `-y`：跳過互動選單，直接依參數安裝（指定 `--agents` 時也不開選單）

</details>

<details class="orca-details">
<summary>台灣用語規則設定</summary>

完整詞表見 [rules/zh-TW.md](./rules/zh-TW.md)。可用 `npx troy-mode rules status` 查看目前的安裝狀態。

    # 1. 預覽（預設）：只顯示會做什麼，不寫入任何檔案
    npx troy-mode rules install

    # 2. 首次安裝：確認預覽後，明確指定目標並加 --apply
    npx troy-mode rules install --target claude --apply

    # 3. 之後規則有新版：先預覽，再套用
    npx troy-mode rules update --target claude
    npx troy-mode rules update --target claude --apply

    # 4. 還原
    npx troy-mode rules remove --target claude --apply    # 只拿掉管理區塊
    npx troy-mode rules restore --target claude --apply   # 用最新備份整檔還原

預設路徑：

| 目標 | 預設檔案 | 環境變數覆寫 |
| :--- | :--- | :--- |
| `codex` | `~/.codex/AGENTS.md` | `CODEX_HOME` → `$CODEX_HOME/AGENTS.md` |
| `claude` | `~/.claude/CLAUDE.md` | `CLAUDE_CONFIG_DIR` → `$CLAUDE_CONFIG_DIR/CLAUDE.md` |
| `agy` | `~/.gemini/GEMINI.md` | 無 |

- 可用 `--target codex,claude,agy` 選目標（`gemini` 是 `agy` 的別名），或用 `--path <檔案>` 指定任意規則檔（可重複）。Orca 沒有自己的規則檔，請選它實際呼叫的 Agent。
- 不指定目標時只能預覽全部三個；`--apply` 一定要明確指定 `--target` 或 `--path`。互動終端機會再問一次 y/N，非互動環境要加 `--yes`。
- 預覽結尾會印出「預覽快照」。加上 `--snapshot <id>` 套用時，只要檔案在預覽後有變動就整批中止。即使沒加，確認後也會重驗一次，變動過的目標會跳過。

**首次安裝**只會在檔尾附加一段由標記包起來的管理區塊，檔案其他位元組原樣保留。如果檔案裡已經有疑似詞表（例如自己寫過「視頻改影片」），預覽會列出行號與原文，並且預設不寫入，必須看過後加 `--allow-duplicates`。工具不會合併或改寫你原有的內容。

**更新**只替換同時符合下列條件的區塊：標記完整且各出現一次、區塊內容的 sha256 與標記上記錄的相同（沒被手改）。任何一項不符，都會跳過並說明原因，檔案不動。

**備份**：每次寫入既有檔案前，先複製到同目錄的 `.troy-mode-backups/rules/<檔名>.<時間>-<隨機碼>.bak`（例如 `~/.claude/.troy-mode-backups/rules/`），驗證內容一致才寫入。寫入是同目錄暫存檔加 `rename` 的原子寫入，並保留原檔權限。`restore` 還原前也會先另存目前內容，所以可以反悔。

**符號連結**：如果規則檔或所在目錄是符號連結（例如用 dotfiles 管理），預覽會顯示解析後的真實路徑，加 `--follow-symlinks` 才會寫入，連結本身保持不變。失效連結、硬連結、非一般檔案與沒有寫入權限的檔案都會跳過。

規則已是最新版時，重跑更新會跳過寫入。

</details>

<details class="orca-details">
<summary>完整技能清單</summary>

| 用途 | 技能 |
|---|---|
| 依任務選擇技能 | `troy-mode` |
| 理解程式流程、設計原因和修改範圍 | `troy-how`、`troy-why`、`troy-blast-radius` |
| 釐清需求、查證資料和學習技術 | `troy-grilling`、`troy-research`、`troy-teach-me`、`troy-wait-what` |
| 比較規則改動、測試程式變更和建立驗證腳本 | `troy-eval`、`troy-interrogate`、`troy-correct`、`troy-create-verify` |
| 潤飾文字與交接工作 | `troy-unslop`、`troy-pause`、`troy-pickup` |

</details>

## 本機開發

```bash
node bin/cli.mjs install --mode link --force -y
npm run validate
npm run test:wizard    # 互動選單的自動化測試
```

修改 `rules/zh-TW.md` 後，先執行 `npm run sync:rules`，再執行驗證。維護規範見 [AGENTS.md](./AGENTS.md)。

## 授權

MIT
