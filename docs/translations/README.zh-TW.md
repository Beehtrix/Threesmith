# Threesmith — 快速開始（繁體中文）

> 本文是英文版 README 的翻譯，英文版為準：[README.md](../../README.md)。

## 快速開始

**1. 先看出問題。** 不需要安裝其他東西，只要這個套件：

```sh
npx -y threesmith doctor          # 依原因分組列出問題，最急的排最前面，並附上後續步驟
npx -y threesmith review          # 0–100 分，`file:line severity [rule] message Fix: ...`
npx -y threesmith check .         # 以無頭模式開啟頁面，列出錯誤並截圖
```

**2. 交給你的代理程式。** 在 Claude Code 裡：

```text
/plugin marketplace add laaielichter/Threesmith
/plugin install threesmith@threesmith
```

或任何 MCP 客戶端：`npx -y threesmith mcp`（[全部客戶端](../../README.md#install-in-your-agent)）。

**3. 提出需求。** *「找出場景全黑的原因並修好它。」* 代理程式每改完一個 three.js 檔案，就會立刻再檢查一次；錯誤和壞掉的資源路徑會直接回傳給代理程式，工作階段一開始也會先看到專案摘要。

## 在你的代理程式中安裝

| 客戶端 | 做法 |
| --- | --- |
| **Claude Code** | 先執行 `/plugin marketplace add laaielichter/Threesmith`，再執行 `/plugin install threesmith@threesmith`（MCP 伺服器、包含受保護路徑的 hooks、13 個 skills、3 個 subagents，以及工具組合與唯讀模式的設定） |
| **Claude Code，僅 MCP** | `claude mcp add threesmith -- npx -y threesmith mcp` |
| **Codex** | `codex mcp add threesmith -- npx -y threesmith mcp --tier premium` |
| **Cursor、VS Code** | 頁面最上方的按鈕 |
| **Gemini CLI** | `gemini extensions install https://github.com/laaielichter/Threesmith` |
| **Cline 及其他** | [llms-install.md](../../llms-install.md)，或 `{ "mcpServers": { "threesmith": { "command": "npx", "args": ["-y", "threesmith", "mcp"] } } }` |
| **Docker** | `Dockerfile` |

從專案資料夾執行代理程式，或加上 `--project <path>`。需要 Node.js 22.12 以上，且專案裡已安裝 `three`。瀏覽器工具需要 `playwright-core` 和 Chromium（`npx playwright-core install chromium`）；`threesmith doctor --env` 會列出缺少的東西。
