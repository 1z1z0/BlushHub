# Codex 桌面版中文界面修复工具

适用于 Windows 10/11。若 `ab.chatgpt.com` 无法访问，Codex 可能无法启用自带的语言包。本工具只更新本地 Statsig 缓存，不更改 DNS、hosts、安装包或语言偏好。

## 收到 EXE 后怎么用

1. 至少启动过一次 Codex 桌面端。保存工作，从托盘完全退出 Codex。
2. 双击 `Codex中文修复工具.exe`，输入 **1** 检测，再输入 **2** 自动备份并修复。独立版自带 Node.js，使用系统自带的 Windows PowerShell 检查进程并持有数据库锁。
3. 重新打开 Codex。若仍显示英文，在 **Settings → General → Language** 选择简体中文。Codex 的 `localeOverride` 设置优先于自动语言选择。
4. 如需撤销，退出 Codex，输入 **3** 并按提示确认。还原会覆盖备份后整个 Local Storage 的更改。工具会先保留一份还原前的副本。

备份位于原目录旁的 `leveldb.blushhub-i18n`，内含本地私有数据，请勿分享。保留时间戳目录及同名校验文件。重复修复时若缓存已启用，不会刷新备份。

## 分发与命令行

维护者在 64 位 Windows、Node.js 22/24 和已安装项目依赖的环境运行 `npm run build:codex-i18n-tool`。只发送 `dist/codex-i18n-fixer/Codex中文修复工具.exe`，接收方无需仓库、BlushHub 或开发工具。生成的 EXE 与构建机器的 Node.js 架构一致，未签名，请通过可信渠道分发并核对文件哈希。

```powershell
.\Codex中文修复工具.exe --check --json
.\Codex中文修复工具.exe --fix --close-codex
.\Codex中文修复工具.exe --restore
.\Codex中文修复工具.exe --move-to-c --close-codex
npm run codex-i18n -- --check
node tools/codex-i18n-fixer/cli.mjs --fix --dir "D:\副本\Local Storage\leveldb" --json
```

不带参数进入菜单。`--close-codex` 只尝试正常关闭桌面窗口，仍在运行或锁冲突时拒绝写入。`--restore` 在命令行直接还原最近一次修复前的完整快照。`--move-to-c` 将安装在非系统盘（如 `D:\WpSystem`）的商店版 Codex 迁回系统盘（`C:`），解决跨盘 `EXDEV` 导致 Local Storage 无法落盘的问题。`--dir` 必须指向已有的 LevelDB 目录。

## 适用范围

- 若 Windows「设置 → 系统 → 存储 → 高级存储设置 → 保存新内容的地方 → 新的应用将保存到」曾改为非系统盘（如 D 盘），商店版 Codex 会落入 `D:\WpSystem`，触发跨盘 `EXDEV` 错误并导致 Local Storage 无法落盘、离线缓存修复失效。工具会自动检测该状态并提供 `--move-to-c` 迁移能力。

- 检测使用系统解析和直连 HTTPS HEAD。失败可能源于 DNS 污染、代理或防火墙，无法单独证明污染。修复和还原无需联网。
- 经 Codex 26.1218 的 SDK 模块验证，界面通过 `getLayer("72216192").get("enable_i18n", false)` 取值。新记录使用 `init-v2` 的 `layer_configs` 和 `values`，已有记录保留其他开关与配置。SDK 根据用户、设备与客户端标识生成缓存键，后缀不固定。工具合并匹配的已有评估，并为当前设备推导匿名和 API 密钥登录的候选键。检测结果是磁盘缓存状态，实际界面需重启确认。
- 自动定位模式下修复时会在本机读取 Codex 的 `auth.json`，仅使用会话中的用户和账户标识推导 ChatGPT 候选键，不输出或上传登录信息。指定 `--dir` 时跳过此步骤。登录信息仅在系统凭据库、禁用本地缓存、IndexedDB 溢出、客户端版本变化或缺少稳定 ID 时可能无法生效。联网刷新或切换账户后可能需要重新检测。

参考 [CSDN《ChatGPT中文界面修复方法》](https://blog.csdn.net/wl350976807/article/details/169739385)。文中的 `4271856326` 是作者环境的缓存后缀。
