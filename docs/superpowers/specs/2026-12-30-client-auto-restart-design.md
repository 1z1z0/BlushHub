# BlushHub 客户端自动重启与进程托管设计（Codex / app-server / Claude Desktop / Antigravity）

**日期:** 2026-12-30  
**状态:** 已确认

## 1. 背景与目标

当前 BlushHub 在写入配置、还原备份、切回官方配置、切换 Claude 桌面端本地路由，以及执行 Codex 中文界面修复 / 系统盘迁移时，都需要用户手动从系统托盘彻底退出目标桌面客户端（并清理残留的 `codex app-server` 后台进程），操作完成后再手动重新打开。尤其在 Windows 上，关闭 Codex 窗口常仅最小化到托盘或残留 `codex app-server` 进程，导致模型目录和配置不生效、中文修复按钮因文件锁被禁用。

本设计目标是把这些重复手工动作自动化、透明化且安全化：

1. **精准的 Windows 桌面端进程托管**：支持检测、优雅关闭、清理残留后台进程并重新启动 **Codex 桌面端（含其 `codex app-server`）**、**Claude 桌面端** 和 **Antigravity**。
2. **配置变更全自动生效闭环**：导入配置、还原备份、切回官方配置、Claude 桌面端启停/切换本地路由时，若目标桌面客户端当前正在运行且开启了自动重启开关，自动完成「安全退出 → 写入/变更配置 → 自动重新启动」。
3. **Codex 中文界面修复与迁移免手退**：Codex 运行中时不再锁死修复/还原/迁移按钮；点击后自动安全关闭 Codex、等待 LevelDB 锁释放、执行操作并校验、随后自动重新打开 Codex。
4. **工具卡片可视化与一键重启**：各桌面端卡片实时显示运行状态（Codex 细化 `app-server` 残留提示），并在运行时提供一键「重启」按钮。

## 2. 边界与非目标

- **不强杀终端 / Claude Code CLI**：Claude Code 运行于用户终端，不自动关闭终端进程，仍提示新开终端或重启 CLI 生效。
- **严禁误杀外部 Codex 会话**：清理 `codex app-server` 时必须严格按父进程关系或 Codex 桌面端安装目录过滤，**绝不终止**用户在 Orca、VS Code、Cursor 或独立终端中运行的外部 `codex` / `codex app-server` 进程。
- **未运行不强行弹窗**：配置变更时，仅对「变更前已运行」的桌面客户端执行自动重启；原本未打开的客户端只写入配置，不主动拉起窗口打扰用户。
- **平台范围**：完整进程检测与自动重启面向 Windows（BlushHub 主平台）；非 Windows 平台优雅降级为安全无操作并返回明确状态，不破坏现有行为。
- **不新增第三方依赖**：沿用 Node.js 22+ 内置模块、Electron 主进程 API 与 Windows PowerShell。

## 3. 方案对比与选型

- **方案 A（采用）：独立进程托管模块 `desktop/client-process.mjs` + 设置开关 + 主进程统一编排**
  - 将进程分类、状态探针、优雅关闭/收尾、重启编排收敛在单一模块，纯函数与执行器分离，便于单元测试覆盖所有进程过滤边界。
  - 在 `desktop/main.mjs` 的配置导入、还原、切回官方、Claude 代理启停与 Codex 中文修复入口统一复用，保证全部路径共享同一套锁与安全边界。
- **方案 B（弃用）：在 `tool-installer.mjs` 与 `codex-i18n-fix.mjs` 各自散落 PowerShell 脚本**
  - 容易产生两套进程匹配规则，难以维护 `codex app-server` 误杀防护，且测试成本高。

## 4. 核心设计要点

### 4.1 进程识别与防误杀规则（`desktop/client-process.mjs`）

- **Codex Desktop**：`Codex.exe`，或路径匹配 `OpenAI.Codex_*\app\ChatGPT.exe`（且存在相邻 `resources\app.asar` 或匹配检测到的 `executablePath`）。
- **Codex 桌面端 `app-server`**：进程名为 `codex.exe` / `codex`，命令行包含 `app-server`，且**必须**满足以下之一：
  1. `ParentProcessId` 属于检测到的 Codex Desktop PID；或
  2. `ExecutablePath` 位于 Codex Desktop 安装目录内（`WindowsApps\OpenAI.Codex_*\`、`Programs\OpenAI\Codex\`、`Programs\Codex\` 或检测到的 Codex 安装根目录下）。
  - 任何来自外部路径且父进程非 Codex Desktop 的 `codex.exe`（如 Orca、编辑器插件、全局 CLI）**一律忽略**。
- **Claude Desktop**：`claude.exe` 且路径位于 `AnthropicClaude`、`Programs\Claude`、`WindowsApps\Claude_*` 或检测到的 `executablePath`。
- **Antigravity Desktop**：`Antigravity.exe` 且路径位于 `Antigravity` 安装目录或检测到的 `executablePath`（永远排除 BlushHub 自身 `process.pid`）。
- **关闭策略**：先对带主窗口的桌面进程调用 `CloseMainWindow()` 优雅退出并轮询等待（约 3 秒）；若仍有托盘常驻进程或归属 `codex app-server` 残留，再仅按精准 PID 列表执行 `Stop-Process -Id <pids> -Force` 收尾并复核退出。

### 4.2 设置开关（`desktop/settings.mjs`）

- 新增布尔设置 `autoRestartClients`（默认 `true`），持久化于本地设置文件。
- 设置页新增开关：**「配置变更后自动重启运行中的桌面客户端」**，开启后影响导入、还原、切回官方与 Claude 本地路由切换。

### 4.3 主进程与 IPC 编排（`desktop/main.mjs` & `desktop/preload.cjs`）

- 新增只读白名单 IPC：`blushhub:restart-tool`（`window.blushHub.restartTool(clientId)`），受客户端串行锁保护。
- `inspectAllTools()` 在每个桌面客户端节点附加 `processStatus`（`running`、`desktopRunning`、`appServerRunning`、`desktopCount`、`appServerCount`）。
- **先停后写再启**（避免运行中的客户端在退出时反写覆盖配置）：
  - `import-tool-config`（在凭证与参数校验通过后）、`restore-tool-config`、`switch-to-official`：若 `autoRestartClients === true` 且目标为桌面客户端且当前正在运行，先安全停止该客户端，再执行配置变更，完成后自动重新启动；若停止或重启失败，不掩盖配置结果，返回 `restartResult` 由 UI 明确提示。
  - `claude-desktop-proxy-toggle`：操作成功且 `autoRestartClients === true` 且 Claude 桌面端正在运行时，自动重启 Claude 桌面端。
  - `codex-i18n-fix` / `codex-i18n-restore` / `codex-i18n-move-to-system-drive`：在 `codex` 锁内先自动安全关闭运行中的 Codex（含 `app-server`）并释放锁，执行对应操作；若操作前 Codex 正在运行，操作成功后自动重新启动 Codex。

### 4.4 渲染层体验（`renderer/`）

- **工具卡片**：展示运行状态芯片（如「运行中」「app-server 残留」）；当客户端或其 `app-server` 正在运行时，主按钮显示「重启」（点击执行干净重启），未运行时显示「打开」。
- **Codex 中文修复面板**：Codex 运行中时不再禁用「一键修复中文」「还原备份」「迁移到系统盘」，改为提示操作时将自动关闭并重开 Codex。
- **Toast 与说明文案**：根据 `restartResult` 精确反馈「已自动重启生效」「当前未运行，随时点击打开即可使用」或「自动重启未完成，请手动重启」；设置页可随时切换自动重启开关。

## 5. 验收标准

- `npm run typecheck`、`npm test`、`npm run build:renderer` 全部通过。
- 新增针对 `desktop/client-process.mjs` 的单元测试，覆盖 Codex Desktop / `codex app-server` 精准匹配与外部 `codex` 防误杀、Claude / Antigravity 识别、优雅关闭与强杀兜底、仅在运行时重启逻辑，以及设置项与 IPC 编排回归测试。
