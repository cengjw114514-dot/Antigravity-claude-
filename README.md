# ag-claude-bridge (方案 A：Claude Code Channels 零轮询本地桥接)

零外部依赖（Node 18+ 原生模块）的 **Antigravity ↔ Claude Code** 本地全自动协作桥接工具：

- **双端 0 空转 Token**：Claude Code 通过原生 **Channels (`notifications/claude/channel`)** 被动接收推送；Antigravity 通过 `dispatch.mjs` 后台阻塞等待，均无 40 秒轮询。
- **代码级防风控护栏**：单任务硬上限 3 轮（自动 `ESCALATE_TO_HUMAN`）、单飞锁（禁止并发）、跨轮冷却（默认 20 秒）、会话任务量/时长软熔断、仅 `127.0.0.1` + 随机 Bearer Token 鉴权。
- **工程化交付门禁**：禁止在 `main`/`master` 直改、每轮自动打 Git WIP checkpoint（支持一键 `rollback`）、支持确定性测试/Lint 硬门禁并生成 `review_bundle.json` + `diff.patch`。

## 快速上手（任意业务项目）

### 方式一：一键安全启动（推荐，100% 保留 `claude-safe.ps1` 防封检测）

在任意业务项目目录下打开 PowerShell，直接运行：
```powershell
claude-bridge
```
或带参数（自动配置硬门禁命令、切开发分支、调节思考强度）：
```powershell
# 默认 -Effort high（兼顾质量与 1~3 分钟快速回传，支持 low/medium/high/xhigh/default）
claude-bridge "D:/path/to/your-project" -Branch "feat/my-task" -Gate "npm test"

# 需要深度思考大招时手动开启 xhigh
claude-bridge "D:/path/to/your-project" -Effort xhigh
```
也可以直接**双击**或将业务项目文件夹**拖拽到** `start-claude-bridge.bat` 上启动。

一键脚本会自动完成：
1. 若项目尚未配置 `.mcp.json`，自动调用 `init-project.mjs` 初始化并写入 `.git/info/exclude`；
2. 若当前在 `main`/`master` 分支，提示创建开发分支；
3. **强制通过 `C:\Users\Admin\.claude-official\claude-safe.ps1` 启动**（绝不绕过或降级裸连 `claude.exe`，完整执行代理端口校验、出口 IP/地区校验、隔离目录与防串用屏蔽）；
4. 自动附加 `--dangerously-load-development-channels server:antigravity-bridge` 启动待命（可加 `-CheckOnly` 仅做预检）。

### 方式二：手动分步启动

#### 1. 初始化业务项目（不污染 Git 历史）
```powershell
node C:/Users/Admin/.gemini/antigravity/scratch/ag-claude-bridge/src/init-project.mjs "D:/path/to/your-project" --gate "npm test"
```
该命令会自动：
- 写入/合并 `.mcp.json`（注册 `antigravity-bridge`）；
- 生成最小权限 `.claude/settings.local.json`（不含 `--dangerously-skip-permissions`）；
- 在 `.claude/CLAUDE.md` 追加 Channel 接单 SOP；
- 写入 `.bridge/config.json` 硬门禁测试命令；
- 把本地配置加入 `.git/info/exclude`，避免误提交。

### 2. 在业务项目切好开发分支并启动 Claude Code
```powershell
Set-Location "D:/path/to/your-project"
git checkout -b feat/my-task
claude --dangerously-load-development-channels server:antigravity-bridge
```
首次启动依次确认 3 个安全提示（信任目录 → 启用 MCP → 确认本地开发 Channel）后，把终端放一边待命即可。

### 3. 在 Antigravity 下达需求
直接在 Antigravity 中说类似：
> “用 claude-channel-orchestrator 把 `D:/path/to/your-project` 的 XXX 模块重构并补齐单测。”

Antigravity 会自动：健康检查 → 写 `spec.md` → 后台派活等待 → 验收 `diff.patch` 与硬门禁测试 → 必要时返工（最多 3 轮）→ 汇报给你。

## 常用手动命令

```powershell
# 检查某个项目的 Bridge 状态
node C:/Users/Admin/.gemini/antigravity/scratch/ag-claude-bridge/src/dispatch.mjs health --project "D:/path/to/your-project"

# 若单轮超时但 Claude 仍在后台继续干活，可无缝重挂等待同一任务（不消耗新轮次）
node C:/Users/Admin/.gemini/antigravity/scratch/ag-claude-bridge/src/dispatch.mjs wait --project "D:/path/to/your-project" --task <task_id>

# 若某轮改崩，一键回滚到该轮前的 commit
node C:/Users/Admin/.gemini/antigravity/scratch/ag-claude-bridge/src/dispatch.mjs rollback --project "D:/path/to/your-project" --sha <base_sha>

# 运行本项目自动化测试
node --test C:/Users/Admin/.gemini/antigravity/scratch/ag-claude-bridge/test/bridge.test.mjs
```

## 环境变量（可在业务项目 `.mcp.json` 的 `env` 调整）

| 变量 | 默认值 | 说明 |
| :--- | :---: | :--- |
| `BRIDGE_PROJECT_DIR` | `cwd` | 目标业务项目根目录 |
| `BRIDGE_MAX_ROUNDS` | `3` | 单 workflow 最大轮次（代码硬顶 5） |
| `BRIDGE_COOLDOWN_SEC` | `20` | 相邻两次派活最小冷却秒数 |
| `BRIDGE_MAX_SESSION_TASKS` | `12` | 单次终端会话最大派活总数 |
| `BRIDGE_MAX_SESSION_HOURS` | `4` | 单次终端会话最长活跃小时数 |
| `BRIDGE_TASK_TIMEOUT_SEC` | `1800` | 单轮超时秒数（默认 30 分钟，最高 3600 秒；超时后自动释放单飞锁，且仍接受迟到的 `report_task_result`） |
| `BRIDGE_DEBUG` | `0` | 设为 `1` 时同步打印日志到 `stderr` |
