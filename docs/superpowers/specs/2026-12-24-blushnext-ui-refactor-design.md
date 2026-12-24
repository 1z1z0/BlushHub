# BlushHub 前端重构设计（基于 BlushNext 组件库）

## 目标与背景

将 BlushHub 的桌面渲染层从原生无构建 HTML/CSS/JS 重构为基于 **BlushNext（Blush UI）** 的 React 19 + TypeScript + Vite + Radix Themes + Lucide + CSS Modules 架构，实现与 BlushNext 一致的视觉语言、无闪烁深浅主题切换、本地 `Google Sans Flex` 字体与 Style A 充值体验，同时完整保留 BlushHub 的全部既有业务能力、主进程安全边界、测试与 Windows 打包链路。

## 方案选择

选用 **方案 A（单仓库自包含，按需同步 BlushNext 公共 UI 源码）**：
- 仅同步 BlushHub 实际使用的 Blush UI 基础层，不引入 Monaco / xterm / Markdown 等聊天和代码编辑器重依赖。
- 避免跨仓库本地路径引用破坏 CI 或其他机器构建，也不退回手写样式复刻。

## 架构与目录结构

- `renderer/` — Vite + React 19 + TypeScript 渲染层源码：
  - `renderer/index.html` — 入口页，保留严格 CSP（允许 `style-src 'self' 'unsafe-inline'` 支持 Radix 浮层定位，允许 `font-src 'self' data:` 加载本地字体）。
  - `renderer/main.tsx` — 挂载根组件。
  - `renderer/ui/` — 从 `F:\BlushNext\blush-desktop\desktop\renderer\ui\` 按需同步的公共组件与样式：
    - `Blush.tsx`（`BlushTheme` / `Tooltip` / `Brand` / `IconAction`）
    - `theme.css`、`fonts/GoogleSansFlex.ttf`、`fonts/OFL.txt`
    - `Desktop.module.css`、`Settings.module.css`
    - `RechargePanel.tsx`、`RechargePanel.module.css`、`qrCode.ts`
    - `brand-icons/`（`openai.svg`、`anthropic.svg`、`google.svg`）
  - `renderer/types/blushHub.ts` — `window.blushHub` 预加载白名单与 IPC 数据结构严格类型定义。
  - `renderer/App.tsx` + `renderer/App.module.css` — 顶层壳层（46px 无边框顶栏、主题同步、256px 左侧栏、圆角主画布、Toast 通知与视图切换）。
  - `renderer/components/AuthStage.tsx` — BlushNext 风格居中登录台（一键登录 / 外部浏览器 PKCE / 唤起登录窗口 / 重试恢复 / 取消等待 / 可折叠自定义站点）。
  - `renderer/components/ToolsView.tsx` — 顶部额度摘要条、可折叠流式下载安装进度抽屉（含取消下载与原生 `<progress>`）、Codex / Claude / Antigravity 三张客户端分组卡片（品牌图标、安装与配置状态、Radix `Select` 分组与模型选择、Claude 高级选项折叠、一键下载/离线安装、本地包安装、打开客户端、官方页面、还原备份、一键导入配置）。
  - `renderer/components/BillingView.tsx` — 轻量适配层，将 `window.blushHub` 的充值与兑换 IPC 映射至 BlushNext `RechargePanel`（含单调状态合并、幂等键、3 秒有界轮询、倒计时到期核验与完成自动刷新余额）。
  - `renderer/components/SettingsView.tsx` — BlushNext `Settings` 分组行风格，含 Radix `SegmentedControl` 三态主题切换（深色/浅色/跟随系统）、自定义持久 API Key、中转站站点地址、国内镜像清单、网页控制台跳转与二次确认退出登录。
- `desktop/renderer-dist/` — Vite 生产构建产物（加入 `.gitignore`），随 `electron-builder` 打包进 `app.asar`。
- `desktop/main.mjs` — `blushhub://app` 自定义协议改为从 `desktop/renderer-dist/` 安全解析静态文件（路径越界检查 + 仅允许 GET + 拒绝隐藏目录/非文件），兼容 `BLUSHHUB_SMOKE_TEST=1`（保留 `id="signInBtn"` 探针）。

## 约束与验收

- 不破坏任何现有主进程/预加载 IPC 契约，现有 `npm test` 全部通过。
- `npm run typecheck`（覆盖主进程与渲染层严格 TypeScript）、`npm run build:renderer` 与 `BLUSHHUB_SMOKE_TEST=1` 冒烟测试全部通过。
- 在无闪烁深浅主题切换、1080×740 与 780×560 最小窗口、键盘焦点导航下界面布局清晰无溢出。
