# BlushHub 客户端自动重启与进程托管 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add safe, accurate Windows desktop process management and automatic restart flows for Codex Desktop (including its `codex app-server`), Claude Desktop, and Antigravity across config import/restore/official-switch, Claude proxy toggling, Codex i18n fixing/migration, and manual card restarts.

**Architecture:** Introduce a dedicated `desktop/client-process.mjs` module with pure process-classification functions and injectable PowerShell execution so all filtering, graceful-close, force-cleanup, and restart state machines are unit-tested without touching real desktop processes. Wire it into `desktop/settings.mjs` (`autoRestartClients`), `desktop/main.mjs` (IPC handlers + before-write stop / after-write relaunch orchestration), `desktop/preload.cjs`, and the React UI (`ToolsView.tsx`, `SettingsView.tsx`, `App.tsx`, `blushHub.ts`).

**Tech Stack:** Node.js 22+ ESM (`node:test`), Electron 35, Windows PowerShell (`Get-CimInstance Win32_Process` / `Get-Process` / `Stop-Process`), React 19, TypeScript 5.8, Radix Themes, Vite 6.

**Spec:** `docs/superpowers/specs/2026-12-30-client-auto-restart-design.md`

## Global Constraints

- Zero new runtime or dev dependencies; use only Node.js built-ins, Electron APIs, existing UI libraries (`@radix-ui/themes`, `lucide-react`), and Windows PowerShell.
- Strictly follow `AGENTS.md`: `npm run typecheck`, `npm test`, and `npm run build:renderer` must all pass before completion.
- Never kill unrelated external `codex` / `codex app-server` processes (e.g. Orca, VS Code, Cursor, global CLI). Only match `codex app-server` whose `ParentProcessId` is a detected Codex Desktop PID or whose `ExecutablePath` resides inside Codex Desktop's install directory.
- Never kill user terminals for `claude-code` CLI; `claude-code` always returns `supported: false`.
- Never launch a desktop client that was not running before a config mutation (`onlyIfRunning: true`).
- Non-Windows platforms must gracefully degrade (no crashes, return `supported: false` / not-running status).

## Review Focus

- **External `codex app-server` safety:** An external `codex.exe app-server` spawned by Orca or global npm/CLI outside Codex Desktop's install path must NOT be matched or stopped even when Codex Desktop is also running.
- **Orphaned Codex Desktop `app-server`:** A lingering `codex.exe app-server` located under `WindowsApps\OpenAI.Codex_*\` after `Codex.exe` already exited must still be detected (`appServerRunning: true`, `running: true`) and cleaned up on restart or stop.
- **Stop-before-write race & recovery:** When `autoRestartClients` is true and a desktop app is running during `import-tool-config`, `restore-tool-config`, or `switch-to-official`, stop it BEFORE writing files (after auth/catalog/credential validation succeeds) and relaunch it afterward; if writing fails after stopping, still report the write error clearly (and do not leave silent failures).
- **Codex i18n busy-lock & LevelDB release:** When Codex is running in tray, `applyCodexI18nFix`, `restoreCodexI18nBackup`, and `moveCodexToSystemDrive` must auto-close Codex, wait for LevelDB `LOCK` release, execute, and relaunch Codex if it was running before; UI buttons must remain clickable when `running || locked`.
- **Switch-to-official `"all"` target:** Stopping/relaunching for `target === "all"` must inspect all three desktop clients (`codex`, `claude-desktop`, `antigravity`), stop only the ones currently running before clearing configs, and relaunch only those that were running.

---

### Task 1: Create `desktop/client-process.mjs` with pure process classification & lifecycle manager

**Files:**
- Create: `desktop/client-process.mjs`
- Test: `test/client-process.test.mjs`

**Interfaces:**
- Consumes: `normalizeClientId` / `normalizeInstallerTarget` conventions (`"codex" | "claude-desktop" | "antigravity" | "claude-code"`), `launchTool(target)` callback.
- Produces:
  - `DESKTOP_MANAGED_CLIENTS = new Set(["codex", "claude-desktop", "antigravity"])`
  - `isManagedDesktopClient(clientId): boolean`
  - `isCodexDesktopProcess(proc, installInfo?): boolean`
  - `isCodexDesktopAppServerProcess(proc, codexDesktopPids, installInfo?): boolean`
  - `isClaudeDesktopProcess(proc, installInfo?): boolean`
  - `isAntigravityDesktopProcess(proc, installInfo?): boolean`
  - `classifyClientProcesses(processes, { clientId, installInfo, selfPid }): { supported, running, desktopRunning, appServerRunning, desktopPids, appServerPids, pids, desktopCount, appServerCount }`
  - `createClientProcessManager({ platform?, selfPid?, runPs?, detectTools?, launchTool?, waitMs? })` returning:
    - `inspectAll(detectedTools?): Promise<Record<"codex" | "claude-desktop" | "antigravity", ClientProcessStatus>>`
    - `inspectClient(clientId, detectedTools?): Promise<ClientProcessStatus>`
    - `stopClient(clientId, { detectedTools?, timeoutMs? }?): Promise<{ ok, supported, wasRunning, stoppedDesktopPids, stoppedAppServerPids, stoppedAppServerCount, error? }>`
    - `restartClient(clientId, { detectedTools?, onlyIfRunning?, timeoutMs? }?): Promise<{ ok, supported, attempted, restarted, wasRunning, skippedReason?, stoppedAppServerCount, error? }>`

- [ ] **Step 1: Write failing unit tests in `test/client-process.test.mjs`**
  Cover:
  - `classifyClientProcesses` for Codex Desktop (`Codex.exe`, `OpenAI.Codex_*\app\ChatGPT.exe`), child `codex.exe app-server`, orphaned `WindowsApps\OpenAI.Codex_*\app\resources\codex.exe app-server`.
  - Anti-false-positive: external `C:\Users\me\.npm-global\codex.exe app-server` (parent PID not Codex Desktop) and `C:\Program Files\Orca\codex.exe app-server` MUST NOT match; normal `codex.exe` interactive CLI without `app-server` MUST NOT match.
  - `classifyClientProcesses` for Claude Desktop (`AnthropicClaude\claude.exe`, `WindowsApps\Claude_*\app\claude.exe`) ignoring `node.exe` / unrelated `claude.exe`.
  - `classifyClientProcesses` for Antigravity (`Programs\Antigravity\Antigravity.exe`), ignoring `selfPid`.
  - `claude-code` returns `{ supported: false, running: false }`.
  - `createClientProcessManager`:
    - `stopClient` when not running returns `{ ok: true, wasRunning: false }`.
    - `stopClient` graceful close succeeds without force-kill; fallback force-kills remaining PIDs only (including `appServerPids`).
    - `restartClient({ onlyIfRunning: true })` skips launch when not running (`skippedReason: "not_running"`).
    - `restartClient({ onlyIfRunning: true })` stops + relaunches when running (or when only `app-server` is lingering).
    - `restartClient({ onlyIfRunning: false })` launches even when not running.
    - Non-Windows platform (`platform: "darwin"`) degrades cleanly without calling PowerShell.

- [ ] **Step 2: Run test to verify it fails**
  Run: `node --test test/client-process.test.mjs`
  Expected: FAIL (`ERR_MODULE_NOT_FOUND`).

- [ ] **Step 3: Implement `desktop/client-process.mjs`**
  - Single fast PowerShell CIM query (`Get-CimInstance Win32_Process`) filtering by candidate executable names (`Codex.exe`, `ChatGPT.exe`, `codex.exe`, `claude.exe`, `Antigravity.exe`) returning JSON array of `{ ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine }`.
  - Safe stop PowerShell script receiving PIDs via env vars (`BH_DESKTOP_PIDS`, `BH_FORCE_PIDS`, `BH_GRACE_MS`): never interpolates untrusted strings into PS source; calls `CloseMainWindow()` on desktop PIDs, waits up to `graceMs`, then `Stop-Process -Id ... -Force` on still-alive classified PIDs only, and returns remaining PIDs.
  - Re-check status after stop to confirm exit before returning `{ ok: true }`.

- [ ] **Step 4: Run test to verify it passes**
  Run: `node --test test/client-process.test.mjs`
  Expected: PASS.

- [ ] **Step 5: Commit Task 1**
  Commit `desktop/client-process.mjs` and `test/client-process.test.mjs`.

---

### Task 2: Add `autoRestartClients` setting to `desktop/settings.mjs`

**Files:**
- Modify: `desktop/settings.mjs`
- Test: `test/client-process.test.mjs` (or existing settings tests)

**Interfaces:**
- Produces: `defaultSettings.autoRestartClients = true`, validated in `validateSettingsPatch`, preserved in `load()` / `update()` / `getPublic()`.

- [ ] **Step 1: Write failing test for `autoRestartClients` default, validation, persistence, and reset**
- [ ] **Step 2: Run test to verify it fails**
- [ ] **Step 3: Add `autoRestartClients: true` to `defaultSettings`, `cloneDefaults`, `validateSettingsPatch`, and `getPublic` in `desktop/settings.mjs`**
- [ ] **Step 4: Run `node --test`**
- [ ] **Step 5: Commit Task 2**

---

### Task 3: Wire process inspection, restart IPC, and auto-restart orchestration into `desktop/main.mjs`, `desktop/preload.cjs`, and `desktop/codex-i18n-fix.mjs`

**Files:**
- Modify: `desktop/main.mjs`
- Modify: `desktop/preload.cjs`
- Modify: `desktop/codex-i18n-fix.mjs` (only if needed to support clean lock-wait / `closeRunning` synergy cleanly without breaking standalone CLI tool)
- Test: `test/client-process.test.mjs`, `test/codex-i18n-fix.test.mjs`

**Interfaces:**
- Consumes: `createClientProcessManager` from `desktop/client-process.mjs`, `settingsStore.get().autoRestartClients`.
- Produces:
  - Preload API: `window.blushHub.restartTool(target)` -> `ipcRenderer.invoke("blushhub:restart-tool", target)`.
  - `inspectAllTools()` attaches `processStatus` (`{ supported, running, desktopRunning, appServerRunning, desktopCount, appServerCount }`) to each tool entry (`codex`, `claude-desktop`, `antigravity`, `claude-code`).
  - `blushhub:import-tool-config`, `blushhub:restore-tool-config`, `blushhub:switch-to-official`, `blushhub:claude-desktop-proxy-toggle`, `blushhub:codex-i18n-fix`, `blushhub:codex-i18n-restore`, `blushhub:codex-i18n-move-to-system-drive` return `restartResult` (and updated `restartHint` / `processStatus` where applicable).
  - Export or structure a small testable orchestration helper (e.g. `runWithAutoRestart` in `desktop/client-process.mjs`) so the stop-before-write / relaunch-after-write & multi-target `"all"` flows are thoroughly unit-tested!

- [ ] **Step 1: Write failing tests for `runWithAutoRestart` (single target, `"all"` target, disabled setting, not-running target, write failure after stop, stop failure, Codex i18n auto-close + reopen)**
- [ ] **Step 2: Run test to verify it fails**
- [ ] **Step 3: Implement `runWithAutoRestart` in `desktop/client-process.mjs` and integrate into `desktop/main.mjs` and `desktop/preload.cjs`**
  - Update `blushhub:switch-to-official` dialog copy when `autoRestartClients` is true (no longer forces user to manually quit first; informs user running desktop clients will be safely closed and restarted automatically).
  - Wrap `blushhub:codex-i18n-fix`, `blushhub:codex-i18n-restore`, `blushhub:codex-i18n-move-to-system-drive` in `withIpcClientLock("codex", ...)`, stopping Codex Desktop + `app-server` beforehand (with brief lock-release retry if needed) and relaunching Codex afterward when it was running before.
  - Ensure `blushhub:restart-tool` uses `withIpcClientLock(clientId, ...)` and returns `{ ok, restarted, wasRunning, stoppedAppServerCount, error, inspection }`.
- [ ] **Step 4: Run `npm test` and `npm run typecheck`**
- [ ] **Step 5: Commit Task 3**

---

### Task 4: Update Renderer types, ToolsView, SettingsView, and App.tsx UX

**Files:**
- Modify: `renderer/types/blushHub.ts`
- Modify: `renderer/App.tsx`
- Modify: `renderer/components/ToolsView.tsx`
- Modify: `renderer/components/SettingsView.tsx`

**Interfaces:**
- Consumes: `window.blushHub.restartTool`, `DetectedToolInfo.processStatus`, `PublicSettings.autoRestartClients`, `RestartOutcome` on import/restore/official/proxy/codex-i18n results.

- [ ] **Step 1: Update TypeScript interfaces in `renderer/types/blushHub.ts`**
  - Add `ClientProcessStatus`, `ClientRestartResult`, `ToolRestartActionResult`, `processStatus?: ClientProcessStatus` on `DetectedToolInfo`, `autoRestartClients: boolean` on `PublicSettings`, `restartResult?: ClientRestartResult` on `ImportToolConfigResult`, `RestoreToolConfigResult`, `CodexI18nResult`, and `restartTool` on `BlushHubApi`.

- [ ] **Step 2: Update `renderer/components/SettingsView.tsx`**
  - Add a switch row under settings for **「配置变更后自动重启运行中的桌面客户端」** backed by `window.blushHub.updateSettings({ autoRestartClients })`, showing a toast on toggle.

- [ ] **Step 3: Update `renderer/components/ToolsView.tsx` and `renderer/App.tsx`**
  - Display live process status chip on `codex`, `claude-desktop`, `antigravity` cards:
    - Desktop + app-server running: `运行中` (green)
    - Codex `appServerRunning && !desktopRunning`: `app-server 后台残留` (warn/amber)
  - Replace/adapt the launch button on desktop cards:
    - When `processStatus?.running` (including Codex `app-server` lingering), show **「重启」** button (triggers `restartTool(clientId)` with spinner/busy state `"restarting"`).
    - When not running, keep **「打开」** button (`launchTool`).
  - Update `CodexI18nPanel`:
    - Do NOT disable `一键修复中文`, `迁移到系统盘`, `还原备份` when `running || locked`; only disable on `busy` (and `!backup` / `report?.ok === false` where appropriate).
    - When `running || locked`, show reassuring note: `"检测到 Codex 正在运行，执行时将自动安全退出并在完成后重新打开。"`
    - After fix/restore/move completes, reflect `result.restartResult` in the status message and refresh tool inspection if needed.
  - Update helper hints & toasts in `ToolsView.tsx` and `App.tsx`:
    - Reflect `autoRestartClients` in inline hints (e.g. `"导入后将自动重启运行中的 Codex（含 codex app-server）以生效"` when enabled).
    - In `handleImportClient`, `handleRestoreClient`, `handleProxyToggle`, and `handleRestartTool`, render clear, human-friendly feedback based on `restartResult`.

- [ ] **Step 4: Run full verification**
  Run:
  ```powershell
  npm run typecheck
  npm test
  npm run build:renderer
  ```
  Expected: All pass with 0 errors.

- [ ] **Step 5: Commit Task 4**
