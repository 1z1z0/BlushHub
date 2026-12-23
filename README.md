# BlushHub

**BlushHub** 是面向 **BlushAPI (`https://blushapi.com`)** 的轻量级独立桌面启动器，专为免去手动切换配置文件（如 CC Switch）的繁琐流程而设计，集成了主流 AI 编程工具的一键下载安装、中转站模型分组一键导入（带自动备份与一键还原）以及客户端内置扫码/兑换码充值能力。

---

## 核心功能

1. **三大官方图形化桌面客户端检测、国内免代理高速镜像 / 内置离线包 / 官方直连三级安装与启动**
   - **三级自动降级安装管线**：
     1. **内置离线包直装（0 流量 / 0 代理）**：若 `BlushHub.exe` 同级或 `resources/` 下存在 `installers/` 离线安装包（`.exe` / `.msix`），界面自动切换为 **「一键离线安装（已内置）」**；同时也提供 **「本地包安装」** 按钮可手动选取任意本地 `.exe` / `.msix` 包部署。
     2. **国内高速镜像源按需直下（免 VPN + 官方 SHA-256 强校验）**：默认自动读取 `<中转站域名>/installers.json`（也可在设置页自定义国内 OSS / COS 清单地址），国内满速直连流式下载并强制校验**官方原始 SHA-256 摘要**防篡改（支持 `.exe`、NSIS `/S` 静默包及 `.msix` 系统级 `Add-AppxPackage` 静默部署）。
     3. **官方源 + 系统代理回退**：镜像未配置或维护时无缝回退至官方直链，底层采用 Electron `net.fetch`（自动继承 Windows 系统代理与 PAC 规则）；`OpenAI.Codex` 在中国大陆区域下还会自动给出微软商店国内 CDN 免代理切区指引。

2. **协议感知的一键模型导入与无损备份还原**
   - **自动拉取账号权限目录**：登录 BlushAPI 后实时同步当前账号已授权的模型分组、计费倍率与支持协议（`openai_responses`、`anthropic_messages`、`gemini_generate_content`），自动过滤不兼容分组。
   - **非破坏性配置合并**：
     - **Codex CLI**：更新 `~/.codex/config.toml` 的 `[model_providers.blushapi]` 与 `~/.codex/auth.json`，完整保留用户原有的 `[mcp_servers.*]` 与 `[projects.*]` 配置。
     - **Claude Code**：更新 `~/.claude/settings.json` 的 `env` 字段（支持可选 Opus / Haiku 分层模型与 `/antigravity` 路由前缀）并标记 `~/.claude.json` 完成引导，完整保留原有权限规则、Hooks 与插件。
     - **Antigravity（官方合规双通道）**：
       1. 向 `~/.gemini/antigravity-cli/settings.json` 写入官方 `customModelsConfig`（`gemini-api://...`）并配置用户级 `GEMINI_API_KEY`。
       2. 向 `~/.gemini/config/plugins/blushapi/` 注入零第三方依赖的 **BlushAPI 中转桥接插件**（含 stdio MCP 服务 `blushapi_list_models` / `blushapi_chat` 与 Skill），在 Antigravity 桌面端即可直接调用中转站任意模型。
   - **专属持久密钥与平滑兼容回退**：优先调用 `POST /api/v1/desktop/client-keys` 签发/复用对应分组的永久密钥；若连接的网关尚未升级该接口，自动无缝回退至桌面复合密钥 + `X-Blush-Group-Id` 分组路由头，开箱即用。
   - **字节级快照与一键还原**：每次写入前自动备份原配置文件，随时可一键恢复导入前状态。

3. **客户端内置额度查询、在线扫码充值与兑换码核销**
   - 顶部与侧栏实时显示当前可用美元额度与生效订阅套餐。
   - 内置在线充值：支持按量余额充值与订阅套餐购买，提供本地离线 SVG 二维码渲染（微信 / 支付宝扫码）及零 Preload 隔离沙箱收银台窗口，每 3 秒自动轮询入账状态。
   - 内置兑换码核销：输入余额充值码或订阅激活码即可即时到账，并可随时查阅最近充值订单与核销记录。

---

## 本地开发与打包

### 环境要求
- Node.js `>= 22.0.0`（推荐 Node.js 22 LTS 或 24）
- Windows 10 / 11（亦兼容 macOS / Linux 基础运行）

### 常用命令

```powershell
# 1. 安装依赖（国内环境可附加 --registry=https://registry.npmmirror.com）
npm install

# 2. 启动桌面客户端
npm run desktop

# 3. 运行 TypeScript 类型检查与全量单元测试
npm run typecheck
npm test

# 4. 一键查询官方最新版与 SHA-256，生成国内 OSS/COS 镜像清单（附加 --download 可直接拉取官方包到本地 installers/）
npm run sync:installers -- --base-url https://your-cn-bucket.oss-cn-hangzhou.aliyuncs.com/blushhub

# 5. 打包免安装目录或 Windows 安装包（Portable + ZIP）
npm run pack:dir
npm run pack:win
```

---

## 目录结构

```text
BlushHub/
├── desktop/
│   ├── main.mjs             # Electron 主进程（自定义 blushhub:// 协议与可信 IPC 校验）
│   ├── preload.cjs          # 最小化只读桥接白名单（window.blushHub）
│   ├── auth.mjs             # PKCE 浏览器登录、safeStorage 加密会话与余额同步
│   ├── oauth-loopback.mjs   # 本机 127.0.0.1 随机端口 OAuth 回调服务
│   ├── catalog.mjs          # 分组与模型目录聚合、协议过滤与客户端密钥签发/回退
│   ├── client-configs.mjs   # Codex / Claude Code / Antigravity 配置生成、备份与还原
│   ├── tool-installer.mjs   # 本机运行环境检测、固定白名单流式安装与终端启动器
│   ├── recharge.mjs         # 内置充值下单、SSRF 支付地址校验、状态核验与兑换码接口
│   ├── payment-window.mjs   # 零特权隔离收银台窗口控制器
│   ├── settings.mjs         # 主题、镜像源、自定义持久密钥与选型记忆存储
│   ├── app-file.mjs         # 原子文件写入与时间戳快照备份还原工具
│   └── renderer/            # 沙箱渲染层（严格 CSP、双主题 Token、零 innerHTML）
└── test/                    # Node.js 内置测试运行器单元测试套件
```
