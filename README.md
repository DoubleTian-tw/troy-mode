# troy-mode

跨專案 AI Agent 工作流工具包（台灣繁體中文為主），同時相容 **Claude Code**、**Codex** 與 **Gemini / Antigravity**。

以 `troy-mode` 作為 Playbook 總路由，依任務性質分流至 14 個專責 Skill，落實「先理解再動手、證據優先、雙盲驗證」的工程工作流。

## 安裝方式

### 1. npm / npx CLI（推薦：同時同步三個 Agent）

```bash
# 全域安裝（預設互動選擇 Agent，或加 -y 直接套用 claude,codex,gemini）
npx troy-mode

# 只裝到當前專案（.agents/skills + .claude/skills + .codex/skills + .gemini/skills）
npx troy-mode install --scope project -y

# 只裝特定幾個 skill
npx troy-mode install --skills troy-how,troy-why,troy-blast-radius -y

# 檢查目前安裝版本、狀態與 symlink 指向（會順便比對 npm 最新版）
npx troy-mode@latest status

# 只看版本比較（本機已安裝 vs npm 最新版）
npx troy-mode@latest check

# 依上次安裝設定（scope / mode / agents / skills）一鍵升級
npx troy-mode@latest update

# 安全移除（僅移除本套件管理的 troy-*，不動其他 skill）
npx troy-mode uninstall
```

常用選項：

- `--scope <global|project>`：安裝範圍（預設 `global`）
- `--agents <list>`：`claude,codex,gemini` 逗號分隔（預設全部）
- `--skills <list>`：指定要處理的 skill（預設全部 15 個）
- `--mode <copy|link>`：`copy` 複製實體檔案（預設）；`link` 連回本機 repo 供開發同步
- `--force`：遇到同名非 symlink 目錄時先備份再覆蓋
- `--offline`：略過 npm 線上版本檢查
- `--json`：以 JSON 格式輸出 `check` 結果
- `--dry-run`：只預覽動作，不寫入檔案

### 2. Vercel Skills CLI

```bash
# 安裝整組
npx skills add DoubleTian-tw/troy-mode -g

# 只裝單一 skill
npx skills add DoubleTian-tw/troy-mode@troy-why -g
```

### 3. Claude Code Plugin

```text
/plugin marketplace add DoubleTian-tw/troy-mode
/plugin install troy-mode
```

### 4. Antigravity Plugin

```bash
agy plugin install https://github.com/DoubleTian-tw/troy-mode
```

## 台灣繁中用語規則（選用）

Skill 只在被呼叫時才載入，一般聊天不會讀到。想讓 Agent 平常就用台灣用語（視頻→影片、質量→品質、信息→資訊…），可以把 [`rules/zh-TW.md`](./rules/zh-TW.md) 同步到 Agent 的全域規則檔。這是選用功能，不會在安裝 Skill 時自動啟用。

```bash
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
```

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

重跑是冪等的：已是最新版就不改檔、不新增備份。要換掉被手改過的區塊，先手動刪除標記之間的內容再重新 `install`。

## 內建 Skills

| Skill | 定位 | 觸發方式 |
| :--- | :--- | :--- |
| `troy-mode` | 個人跨專案工作流總入口（Playbook Router） | 手動 (`/troy-mode`, `$troy-mode`) |
| `troy-how` | 唯讀追蹤程式呼叫鏈、模組邊界與 State Owner | 手動 |
| `troy-why` | 查證 `git log` / PR / 歷史文件，區分事實、推論與空白 | 手動 |
| `troy-blast-radius` | 找出 grep 看不到的隱性耦合並實跑證實關鍵假設 | 手動 |
| `troy-grilling` | 依設計樹逐輪深度盤問，逼出未定決策 | 自動 / 手動 |
| `troy-research` | 從一手來源查證技術與產品問題，產出可追溯筆記 | 自動 / 手動 |
| `troy-teach-me` | 觀念採蘇格拉底式引導；Review 採白話直解 + 漸進小圖 | 自動 / 手動 |
| `troy-wait-what` | 將上一段難懂的 AI 回覆用台灣繁中白話重述 | 手動 |
| `troy-eval` | 雙盲 A/B 評測工作流程，驗證 skill／規範改動前後差異 | 手動 |
| `troy-interrogate` | 在獨立臨時 worktree 平行實跑 repro 打壞改動，只保留實測失敗項 | 手動 |
| `troy-correct` | 歸類重複 ≥ 2 次的錯誤，按架構→型別→Lint→測試堵洞並紅燈反證 | 手動 |
| `troy-create-verify` | 讀專案原始碼建立或健檢更新 `verify-<app>` 實機驗證腳本與功能地圖 | 手動 |
| `troy-unslop` | 清理文件、PR 說明與文章裡的 AI 腔與空洞套話，保留技術原意 | 手動 |
| `troy-pause` | 主動暫停任務並寫入跨 Agent 共用的交接檢查點（預設不動 Git） | 手動 |
| `troy-pickup` | 讀取交接檢查點，或在突然斷線時跨 Claude/Codex/Antigravity/Cursor 撈紀錄接續 | 手動 |

## 本機開發與驗證

```bash
# 將本機三個 Agent 透過 symlink 連回此 repo 開發
node bin/cli.mjs install --mode link --force -y

# 驗證所有 skill frontmatter、路由表、可移植性、CLI 行為與 rules 資料保護回歸測試
npm run validate

# 改了 rules/zh-TW.md 之後，同步 troy-unslop 內的副本
npm run sync:rules
```

維護與撰寫規範見 [AGENTS.md](./AGENTS.md)。

## License

MIT
