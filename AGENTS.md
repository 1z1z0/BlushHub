# BlushHub Agent 开发与发版规范

本文件约束所有在本仓库工作的 AI Agent 与开发者，重点规范 **软件自更新机制**、**国内直连镜像** 与 **发版打包流程**。

---

## 1. 多人协作同步与变更前后检查

### 1.1 开工前必先同步远端（防多人撞车铁律）

本仓库由多人协作维护（如 `YSFriend` / `1z1z0`）。每次开始新需求、修 Bug、发版或派发子 Agent / Codex 改代码前，**必须先同步远端状态**：

```powershell
git fetch origin --prune --tags
git status -sb
git log --oneline HEAD..origin/main
```

- 若 `origin/main` 有同伴的新提交：必须先同步到本地（无本地提交时 `git pull --ff-only origin main`，有未推送提交时先确认并变基/合并），阅读同伴刚改过的相关文件后再开工，避免重复开发或覆盖思路。
- 严禁对 `main` 分支执行 `git push --force` / `--force-with-lease`。
- 推送前若远端又有新提交，先拉取合并并重新通过下方全部检查后再推送。
- 较大功能建议在短生命周期独立分支完成，合并前先与 `origin/main` 对齐。

### 1.2 变更前后的基本检查

任何代码改动提交前，必须在本仓库根目录运行并通过：

```powershell
npm run typecheck
npm test
```

若修改了渲染层（`renderer/`），还需验证前端构建：

```powershell
npm run build:renderer
```

---

## 2. 软件自更新与国内直连架构规范

核心实现位于 `desktop/app-updater.mjs` 与 `desktop/main.mjs`，任何改动必须遵守以下约束：

1. **国内直连优先 + GitHub 并行与回退**
   - 检查更新时并行请求国内官方镜像清单（`<origin>/blushhub-update.json` → `<origin>/downloads/blushhub.json` → `fastly/testingcf.jsdelivr.net/.../installers/blushhub-web.json`）与 GitHub Releases API。
   - 镜像先返回时，仅等待短暂宽限期（默认 `1.5s`）后即中止挂起的 GitHub 请求，避免国内无代理环境卡等超时。
   - 当镜像与 GitHub 返回**相同版本号且 SHA-256 一致**时，必须合并下载列表并将**国内镜像 URL 排在第一顺位**、GitHub 作为自动回退源。
   - 同源清单（`sameOrigin: true`）支持以 `/` 开头的同源相对下载路径，并强制经过 `validateMirrorDownloadUrl()` 的公网 HTTPS 校验（禁止 HTTP、内网/回环地址和跨源重定向）。

2. **`app.asar` 增量热更新与安全红线**
   - 增量包命名规范：`BlushHub-App-<version>-e<electronMajor>.asar`（例如 `BlushHub-App-0.2.6-e35.asar`）。
   - **仅在同时满足以下条件时才允许增量热更**，否则必须自动降级为完整 NSIS 安装包（`BlushHub-Setup-<version>.exe`）：
     1. 非交互向导模式（`interactive !== true`）且为 Windows 已安装版（`isPackaged === true`、`PORTABLE_EXECUTABLE_FILE` 为空、`resources/app.asar` 与 `resources/` 可写）；
     2. **Electron 主版本号严格一致**（`runningElectronMajor === asarAsset.electronMajor`，跨 Electron 大版本必须走全量 NSIS）；
     3. 清单或 Release 资产提供合法的 **64 位 SHA-256 摘要**；
     4. 下载完成后通过 **精确字节数 + SHA-256 + `verifyAsarHeader()`（ASAR Pickle 头与 `package.json`/`desktop` 索引）** 三重校验。
   - 替换 `resources/app.asar` 必须通过退出后独立脚本进行**同盘原子替换 + 失败自动从 `.bak` 回滚**，且不得删除 `build/installer.nsi` 对用户离线 `installers/` 目录的升级保留逻辑。
   - 增量包因网络/404/不可用失败时，自动无感回退下载全量 NSIS；但遇到 **SHA-256 / 体积 / 非 HTTPS 安全校验失败** 时必须直接报错拦截，**禁止静默跳过安全错误**。

---

## 3. 标准打包与发版流程（必须严格执行）

### 铁律：镜像站与 GitHub Release 必须使用同一份二进制（SHA-256 一致）
> Windows 上本地打包与 GitHub Actions 打包的 `.exe` / `.asar` 会因时间戳等差异产生不同的 SHA-256。  
> 若 `blushapi.com` 与 GitHub Release 的同版本文件 SHA-256 不一致，客户端出于安全考虑将拒绝合并镜像源并回退到 GitHub。  
> **因此：必须以同一次构建产物为准（推荐以 GitHub Actions `v*` tag 构建产物为唯一真源），严禁把本地构建的包传镜像站同时又让 CI 重新编一份传 GitHub！**

### 发版步骤

1. **升级版本号并本地验证**
   - 同步更新 `package.json` 与 `package-lock.json`（根字段与 `packages[""]`）的 `version`（例如 `0.2.10`），按需更新发版说明。
   - 若修改了 Codex 中文修复逻辑（`desktop/codex-i18n-fix.mjs`、`desktop/codex-leveldb.mjs`、`tools/codex-i18n-fixer/`），同步重新打包独立工具并记录其字节数与 SHA-256：
     ```powershell
     npm run build:codex-i18n-tool
     # 产物：dist/codex-i18n-fixer/Codex中文修复工具.exe
     ```
   - 在仓库根目录运行并通过全部校验：
     ```powershell
     npm run typecheck
     npm test
     npm run build:renderer
     ```

2. **提交并合并到 `main`，打 Tag 触发 CI 构建**
   - 合并至 `main` 后打 `v<version>` tag 并推送到 `origin`（注意：推送远端前需征得用户确认）。
   - 使用 `gh run list --repo 1z1z0/BlushHub` / `gh run watch <runId> --exit-status` 等待 `.github/workflows/release.yml` 跑完。CI 会自动执行：
     - `npm run typecheck` & `npm test`
     - `npm run pack:installer`（生成 NSIS / Portable / ZIP）
     - `npm run prepare:update-artifacts`（提取并校验 `BlushHub-App-<version>-e<major>.asar`，生成 `dist/blushhub-update.json`）
     - 将 5 个产物全部上传至 GitHub Release `v<version>`。
   - 通过 `gh release view v<version> --repo 1z1z0/BlushHub --json assets` 获取全部产物的权威精确字节数与 `sha256` 摘要。

3. **同步同一份 CI 产物到国内镜像站（`blushapi.com` / OSS / COS / R2）**
   - **推荐直接在镜像服务器上从 GitHub Release 拉取 5 个 CI 产物到临时目录，逐一校验 `sha256sum` 与精确字节数一致后，再 `chmod 644` 并原子 `mv -f` 到线上目录**（避免本机下载再上传耗时，且确保零半写状态）。
   - 同步清单如下：
     - `/downloads/BlushHub-Setup-<version>.exe`
     - `/downloads/BlushHub-Portable-<version>.exe`
     - `/downloads/BlushHub-<version>-win-x64.zip`
     - `/downloads/BlushHub-App-<version>-e<major>.asar`
     - `/downloads/Codex-I18n-Fixer.exe`（若独立中文修复工具有更新，上传本地 `npm run build:codex-i18n-tool` 产物并在服务端核对 SHA-256 后原子替换）
     - `/blushhub-update.json`（直接使用 CI 生成的 `blushhub-update.json`；若镜像域名不是 `https://blushapi.com/downloads`，将镜像 URL 前缀替换为实际前缀，并保留 `setup_url` / `asar_url` 指向 GitHub 作为回退）
     - `/downloads/blushhub.json`（官网下载页清单：完整更新 `version`、`updated_at` 以及 `setup_*`、`portable_*`、`asar_*`、`zip_*`、`codex_i18n_fixer_*` 的路径、镜像 URL、体积、字节数与 SHA-256）

4. **回填仓库内兜底清单 `installers/blushhub-web.json` 并刷新 CDN**
   - 将 CI 最终产物的精确字节数、SHA-256 以及 `setup_*`、`portable_*`、`asar_*`、`zip_*` 字段写入 `installers/blushhub-web.json`，提交并推送到 `origin/main`，保证 jsDelivr 公共 CDN 兜底同样具备国内直连与增量热更能力。
   - 推送后主动刷新 jsDelivr 缓存，避免客户端短时间命中旧版清单：
     ```powershell
     Invoke-RestMethod 'https://purge.jsdelivr.net/gh/1z1z0/BlushHub@main/installers/blushhub-web.json'
     ```

5. **同步更新 `blushapi.com` 主站兜底清单并部署前端**
   - 同步更新主站仓库（`BlushAPI`）的默认兜底版本、下载链接、体积与 `setupSha256`：
     - `frontend/src/utils/desktopClientDownload.ts`（`DEFAULT_DESKTOP_CLIENT_MANIFEST`）
     - `frontend/public/downloads/blushhub.example.json`
     - `frontend/src/components/common/__tests__/DesktopClientSection.spec.ts`
   - 运行主站前端单测（`DesktopClientSection.spec.ts`）与构建（`pnpm build`），推送至主站自有远端（`blushapi main`，注意勿推向上游只读 `origin`），并按主站运维规范备份旧静态壳后覆盖发布前端产物（发布时保留 `/downloads/` 目录）。

6. **线上全链路验收（必做）**
   - 核对 `https://blushapi.com/blushhub-update.json` 与 `https://blushapi.com/downloads/blushhub.json` 返回 `v<version>`，且 `sha256` / `asar_sha256` 与 GitHub Release `v<version>` 完全一致。
   - 对 `https://blushapi.com/downloads/` 下全部二进制（`Setup` / `Portable` / `ASAR` / `ZIP` / `Codex-I18n-Fixer.exe`）发起 `HEAD` 请求，确认均返回 HTTP `200` 且 `Content-Length` 与权威字节数一致（未误返回 SPA HTML）。
   - 核对 `https://fastly.jsdelivr.net/gh/1z1z0/BlushHub@main/installers/blushhub-web.json` 已返回 `v<version>` 与对应 `setup_sha256`。
   - 核对主站存活：`https://blushapi.com/health`（`{"status":"ok"}`）、`/`（`200`）、`/api/v1/settings/public`（`200`）。

7. **本地打包验证（可选，用于发版前自测）**
   ```powershell
   npm run pack:installer
   npm run prepare:update-artifacts
   # 如需指定自定义镜像地址前缀（例如国内 OSS/COS 或 Cloudflare R2）：
   node tools/prepare-update-artifacts.mjs --mirror-base-url https://dl.example.com/blushhub
   ```
