---
name: gemini-session-ops
description: Gemini 网页会话操控、多窗口调度与额度监控（基于 MCP-SuperAssistant-G 本地桥接 127.0.0.1:3399 + 仿人类 DOM 操作）。当需要向本地已登录的 Gemini 网页投递提示词、新开任务会话（自动选“任务”模式并强制校验/切回 Neon 模型）、收割回复、查看多窗口会话列表、或查询五小时/周额度（/usage）时使用。触发词：gemini-session-ops、操控 Gemini、投递 Gemini、Gemini 额度、五小时额度、周额度、Neon、任务模式、gemini_send。
---

# gemini-session-ops

本技能直接绑定本地仓库 **`D:\code\MCP-SuperAssistant-G`**（扩展加载目录：`D:\code\mcp-superassistant-g-v0.2.8-chrome`）。

## 启动前检查

1. 确认两个后台服务正在运行（如未运行则启动）：
   - **Gemini 桥接服务**（`http://127.0.0.1:3399`）：`D:\code\MCP-SuperAssistant-G\start-bridge.ps1`
   - **MCP SSE Proxy**（`http://localhost:3006/sse` → 远端 `rmc`）：`D:\code\MCP-SuperAssistant-G\start-proxy.ps1`
2. 每次操作前先跑健康检查与会话列表：

```powershell
node D:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs --health
node D:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs --tabs
```

## 核心操作纪律（必守）

- **禁止命令行直接拼多行提示词（防截断只发标题）**：
  - 任何多行或长提示词，**必须先写入临时文件**（如 `.txt`/`.md`），再用 `@文件路径` 传给 `gemini_send.mjs`（或直接 `POST http://127.0.0.1:3399/send` 传 JSON）；严禁在 PowerShell 命令行直接传含换行的字符串。
  - **一次性自包含投递**：Gemini 各会话之间**记忆完全隔离、互不共享**，禁止“先发标题、再补正文”；必须把任务目标、仓库基线、约束边界一次性写进同一份提示词文件发出去。
  - **发送后必核验**：发送完成后如发现只看到标题或怀疑缺失，立刻用 `--tail --conv <会话ID>` 核对 `USER` 轮次实际内容。
- **账号与服务器调度优先级（最高原则）**：
  1. **优先使用 `192.168.1.108`（asip）上的 Gemini 账号**（`xghfonrhutkvwz@gmail.com`、`uuddynpcstor68555@gmail.com` 等），其次再使用本机账号；
  2. **优先使用 PRO 账号 + `Neon` 模型**，Plus 等不支持 `Neon` 的账号仅作兜底（发送前会自动回退当前可用模型）；
  3. 新任务统一用 `--new` 交由 `127.0.0.1:3399` 按「PRO 优先 → 108 优先 → 轮询均分」自动派发，或先跑 `--quota` 查看 `accounts-quota.json` 确认额度均衡。
- **新开会话不覆盖旧会话，用完自动关闭临时页**：
  - `--new` 默认新建独立标签页、选 **任务** 模式、校验 **Neon**、自动在正文前粘贴 `@Rmc @Chatgpt Session Ops `、遇到权限弹窗自动优先点 **始终允许**。
  - 由 `--new` 或工具新开的页面在收割回复后自动关闭（不碰用户自己开的窗口）；如需保留页面查看，加 `--keep-tab`。
- **遇到 `Receiving end does not exist`**：说明该标签页在扩展重载前打开，刷新一下页面或改用 `--conv <会话ID>` 即可自动恢复。
- **仿人类低风控操作**：所有点击使用完整指针事件序列 + 随机停顿，输入走原生 `execCommand('insertText', ...)`；`--usage` 默认不强制刷新页面，多窗口串行查询。
- **远端 43 服务器调用**：可通过 `rmc` 的 `exec_command` 在本机直接运行 `gemini_send.mjs`，或在云端 `so-mcp` 调用 `chatgpt.session.create/send(provider="gemini")`。

## 常用命令速查

```powershell
# 1. 新开任务会话并等待回复（自动“任务”模式 + Neon）
node D:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs --new "你的提示词"
node D:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs --new @prompt.txt

# 2. 向指定标签页或会话 ID 继续发送
node D:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs --tab <tabId> "继续"
node D:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs --conv <convId> "继续"

# 3. 只读取会话完整对话与最新回复
node D:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs --tail --tab <tabId>
node D:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs --tail --conv <convId> --json

# 4. 查询五小时额度与周额度（串行读取各窗口 /usage 并自动写入插件 accounts-quota.json）
node D:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs --usage
node D:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs --usage --client <id> --refresh --json

# 5. 直接查看插件内已记录的各在线账号可用额度与刷新时间（不触碰浏览器）
node D:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs --quota
```

## 账号额度记录文件

- 每次执行 `--usage` 或 `GET /usage` 时，会自动更新插件内记录文件：
  `C:\Users\Administrator\.gemini\config\plugins\gemini-session-ops\accounts-quota.json`
- 记录字段包含：账号邮箱（`account`）、`clientId`、套餐（`plan`）、五小时与每周的 `usedPercent` / `availablePercent` / `resetText`（刷新时间）及 `checkedAt`。

## 完整参考文档

- 详细操作与 HTTP API 说明：`D:\code\MCP-SuperAssistant-G\GEMINI_BRIDGE_GUIDE.md`
- 桥接服务端：`D:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\server.mjs`
- CLI 客户端：`D:\code\MCP-SuperAssistant-G\scripts\gemini-bridge\gemini_send.mjs`
