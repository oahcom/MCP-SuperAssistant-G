# Gemini 本地桥接与远端 MCP 使用说明

本文档说明 `d:\code\MCP-SuperAssistant-G` 当前已配置的两条链路：

1. **网页 Gemini → 远端 MCP（原项目功能）**：网页里的 Gemini 通过扩展和本地 SSE Proxy 调用 43 服务器的 `rmc` 工具（`https://mcp.oachom0831.xyz/mcp`）。
2. **本地 / 远端 Agent → 网页 Gemini（新增本地桥接）**：本地命令行或 HTTP 接口（对齐 `chatgpt-session-ops`）直接控制你已登录的 Ant Browser / Chrome 里的 Gemini 会话收发消息、切换任务模式/模型、查询额度。

---

## 一、日常启动

需要保持两个后台服务运行（任一重启后重新运行对应脚本即可）：

```powershell
# 1. 启动本地 MCP Proxy（http://localhost:3006/sse -> 43 服务器 rmc）
cd d:\code\MCP-SuperAssistant-G
.\start-proxy.ps1

# 2. 启动本地 Gemini 桥接服务（http://127.0.0.1:3399）
cd d:\code\MCP-SuperAssistant-G
.\start-bridge.ps1
```

> 扩展加载目录说明：当前 Ant Browser 4 个实例加载的扩展目录为 `D:\code\mcp-superassistant-g-v0.2.8-chrome`（原版已备份到 `D:\code\mcp-superassistant-g-v0.2.8-chrome.bak`）。如后续修改源码并运行 `npx -y pnpm@9.15.1 build`，需同步 `dist/` 到该目录并在 `chrome://extensions/` 点击**重新加载**。

---

## 二、命令行工具（`gemini_send.mjs`）

脚本位置：`d:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs`

### 1. 检查桥接与浏览器连接状态

```powershell
node d:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs --health
```

### 2. 列出所有浏览器窗口中的 Gemini 会话

```powershell
node d:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs --tabs
```

输出会包含每个标签页的 `tabId`、`*`（当前激活页）、标题与 URL，例如：
`[1207149253]* 用量 (https://gemini.google.com/usage)`

### 3. 新开会话并发送（必看：防截断、多轨隔离与自动关闭）

> **重要铁律**：
> 1. **多行/长提示词必须写文件再用 `@文件路径` 传入**（或直接调 `POST /send` JSON），**严禁**在 PowerShell 命令行里直接拼带换行的长文本，否则极易被截断成只有第一行标题。
> 2. **每个 Gemini 会话记忆完全独立，互不共享**：必须把背景、基线、分工边界一次性写进同一份提示词文件，不要先发标题再分轮补发。
> 3. `--new` 会按「**PRO 账号优先 → `192.168.1.108` 优先 → 轮询均分**」自动选号新开标签页，默认选“任务”模式、校验 `Neon`（Plus 自动回退）、自动带上 `@Rmc @Chatgpt Session Ops `、遇到权限弹窗自动点**始终允许**，并在拿到回复后**自动关闭工具新开的标签页**（绝不关闭你本人原有窗口；如需保留可加 `--keep-tab`）。

```powershell
# 正确做法：先写文件，再用 @文件路径 投递
node d:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs --new @d:\code\scratch\task_a.txt

# 或通过标准输入管道传入
Get-Content d:\code\scratch\task_a.txt -Raw | node d:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs --new
```

### 4. 向已有会话继续发送

可通过 `--tab <tabId>` 或 `--conv <会话ID或URL>` 指定目标会话（若该会话未打开，`--conv` 会自动新开标签页打开它）：

```powershell
node d:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs --tab 1207149249 "继续"
node d:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs --conv 6de1312bf1af8dfc "继续分析"
```

**常用发送参数：**
- `--model <name|any>`：发送前检查并确保使用指定模型，默认 `neon`（如页面自动切到“氢”等其他模型会自动切回）；传 `--model any` 可跳过检查。
- `--mode <task|chat>` 或 `--task` / `--chat`：切换分段模式（`--new` 默认 `task`，即“任务”模式）。
- `--no-wait`：只负责填入并点击发送，不等回复完成立即返回。
- `--timeout <ms>`：等待回复超时时间，默认 `180000`（3 分钟）。
- `--json`：输出完整 JSON（含 `tabId`、`url`、`model`、`mode`、`reply`、`turns`）。

### 5. 查看对话记录与最新回复

```powershell
node d:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs --tail --tab 1207149249
node d:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs --tail --conv 6de1312bf1af8dfc --json
```

### 6. 查询五小时额度与周额度（`--usage`）

串行读取各个浏览器实例的 `https://gemini.google.com/usage` 页面：

```powershell
# 读取所有已连接窗口的额度（默认不强制刷新已有 /usage 页面）
node d:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs --usage

# 仅查询指定客户端或标签页，并强制刷新获取最新数据
node d:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs --usage --client 6 --refresh
node d:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs --usage --json
```

---

## 三、本地 HTTP API（`http://127.0.0.1:3399`）

如由本地脚本或其它程序直接调用：

| 方法与路径 | 说明 |
| --- | --- |
| `GET /health` | 返回桥接服务状态与已连接的扩展实例数量（`clients`） |
| `GET /tabs` | 列出所有窗口中打开的 `gemini.google.com` 标签页 |
| `GET /messages?tabId=...&conv=...` | 读取指定会话的对话轮次与生成状态（`isGenerating`） |
| `GET /usage?clientId=...&tabId=...&refresh=0\|1` | 读取五小时额度（`fiveHour`）与周额度（`weekly`） |
| `POST /new-chat` | 打开新的 Gemini 会话标签页 |
| `POST /send` | 发送提示词，请求体：`{ "prompt": "...", "tabId": 123, "conv": "...", "newChat": false, "model": "neon", "mode": "task", "wait": true, "timeoutMs": 180000 }` |

---

## 四、网页 Gemini 调用远端 MCP（43 服务器 `rmc`）

1. 确保 `.\start-proxy.ps1` 正在运行（监听 `http://localhost:3006/sse`）。
2. 在 Gemini 页面打开 **MCP SuperAssistant G** 侧栏：
   - 连接类型选 **SSE**，Server URI 填 `http://localhost:3006/sse`，点击 **Connect**。
   - 在 **Tools** 标签页确认 `rmc.*`（共 11 个工具：`read`、`write_file`、`apply_patch`、`search`、`exec_command`、`list_devices` 等）已启用。
3. 在输入框旁点 **MCP → Insert** 插入工具说明后即可提问；验证一次手动 **Run** 正常后，可开启“自动执行 / 自动插入 / 自动发送”实现多轮闭环。

---

## 五、从 43 远端服务器调用本机 Gemini

- **方式 A（推荐，直接走 `rmc`）**：43 服务器上的 Agent 通过 `rmc` 的 `exec_command` 直接在本机执行 `node d:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs ...`。
- **方式 B（不走 `rmc`，43 本机直连 HTTP）**：从本机开启 SSH 反向隧道：
  ```powershell
  ssh -N -R 3399:127.0.0.1:3399 43.138.133.238
  ```
  之后在 43 服务器上直接请求 `http://127.0.0.1:3399`。

---

## 六、仿人类与低风控说明

- 所有操作直接运行在你已登录的真实 Ant Browser 会话内，不启动无头浏览器。
- 点击（输入框、模型选择器、任务切换、发送按钮）均走 `scrollIntoView` + 随机坐标偏移的完整指针事件序列（`pointerdown → mousedown → pointerup → mouseup → click`），各步之间带随机延迟。
- 文本输入使用浏览器原生 `document.execCommand('insertText', ...)` 模拟粘贴触发编辑器状态。
- `--usage` 默认不强制刷新页面，不闪开闪关标签页，多窗口串行查询且间隔 `800–1700ms`。

---

## 七、常见问题

- **报错 `Chrome extension is not connected to gemini-bridge`**：确认 `.\start-bridge.ps1` 正在运行，并在 Ant Browser 的 `chrome://extensions/` 重载 **MCP SuperAssistant G**。
- **旧标签页报 `Failed to read Gemini messages` 或 `Timed out waiting for Gemini tab ... to load`**：该标签页是在重载扩展前打开的，旧内容脚本已失效，在浏览器里**刷新一下该标签页**即可恢复。
- **远端 `rmc` 提示重新登录**：本地 `mcp-remote` 缓存的 OAuth token 过期时会再次弹出 Keycloak 登录页，用 `mcp-link` 账号完成一次授权即可。
