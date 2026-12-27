/**
 * app-updater.mjs checks GitHub Releases (with optional `<origin>/blushhub-update.json`
 * domestic mirror fallback) for newer BlushHub versions, downloads the latest
 * `BlushHub-Setup-*.exe` installer with streaming byte/percentage progress and
 * SHA-256 digest verification, and triggers a seamless self-upgrade & restart.
 */
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateMirrorDownloadUrl } from "./tool-installer.mjs";

export const DEFAULT_GITHUB_REPO = "1z1z0/BlushHub";
const CHECK_TIMEOUT_MS = 10_000;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;

export function parseSemverParts(rawVersion) {
  const cleaned = String(rawVersion || "")
    .trim()
    .replace(/^[vV]/, "");
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(cleaned);
  if (!match) return null;
  return {
    normalized: `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}${match[4] ? `-${match[4]}` : ""}`,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || "",
  };
}

/**
 * compareSemver returns:
 *   1 if `a > b`
 *   0 if `a == b`
 *  -1 if `a < b`
 */
export function compareSemver(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  if (pa.prerelease !== pb.prerelease) {
    return pa.prerelease > pb.prerelease ? 1 : -1;
  }
  return 0;
}

function extractSha256Digest(rawDigest) {
  if (typeof rawDigest !== "string") return null;
  const trimmed = rawDigest.trim();
  if (SHA256_HEX_RE.test(trimmed)) return trimmed.toLowerCase();
  const prefixed = /^sha256:([0-9a-fA-F]{64})$/i.exec(trimmed);
  return prefixed ? prefixed[1].toLowerCase() : null;
}

export function selectBestWindowsAsset(assets = []) {
  if (!Array.isArray(assets)) return null;
  const valid = assets.filter(
    (item) =>
      item &&
      typeof item.name === "string" &&
      typeof item.browser_download_url === "string" &&
      item.name.toLowerCase().endsWith(".exe") &&
      !item.name.toLowerCase().includes("__uninstaller") &&
      validateMirrorDownloadUrl(item.browser_download_url),
  );
  if (valid.length === 0) return null;

  // Prefer the NSIS Setup installer (`BlushHub-Setup-*.exe`) for seamless in-place upgrade
  const setupExe = valid.find((a) => /setup/i.test(a.name));
  const chosen = setupExe ?? valid.find((a) => /portable/i.test(a.name)) ?? valid[0];
  return {
    name: chosen.name,
    downloadUrl: chosen.browser_download_url,
    sizeBytes: Number(chosen.size) || 0,
    sha256: extractSha256Digest(chosen.digest || chosen.sha256),
    installerKind: /setup/i.test(chosen.name) ? "nsis" : "portable",
  };
}

export function createAppUpdater({
  currentVersion,
  githubRepo = process.env.BLUSHHUB_GITHUB_REPO || DEFAULT_GITHUB_REPO,
  getGatewayOrigin = () => "https://blushapi.com",
  fetcher = globalThis.fetch,
  openExternal,
  quitAndInstall = (exePath, args) => {
    const child = spawn(exePath, args, {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  },
  onAppQuit = () => {},
  onStatusChange = () => {},
}) {
  let state = {
    phase: "idle", // idle | checking | available | up-to-date | downloading | ready | installing | error
    currentVersion: parseSemverParts(currentVersion)?.normalized || String(currentVersion || "0.1.0"),
    latestVersion: null,
    hasUpdate: false,
    releaseUrl: `https://github.com/${githubRepo}/releases`,
    releaseNotes: "",
    publishedAt: null,
    assetName: null,
    assetSizeBytes: 0,
    percent: null,
    downloadedBytes: 0,
    speedMBps: 0,
    message: "",
    error: null,
  };

  let activeDownloadCtrl = null;
  let latestCandidate = null;
  let downloadedFilePath = null;

  function updateState(patch) {
    state = { ...state, ...patch };
    onStatusChange({ ...state });
    return { ...state };
  }

  async function fetchGithubLatestRelease() {
    const headers = {
      Accept: "application/vnd.github+json",
      "User-Agent": `BlushHub-Updater/${state.currentVersion}`,
      "Cache-Control": "no-cache",
    };

    const latestApiUrl = `https://api.github.com/repos/${githubRepo}/releases/latest`;
    const res = await fetcher(latestApiUrl, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });

    if (res.status === 404) {
      // Check `/releases?per_page=5` in case only tagged releases exist, or detect private repo 404
      const listRes = await fetcher(`https://api.github.com/repos/${githubRepo}/releases?per_page=5`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
      if (listRes.status === 404) {
        return {
          ok: false,
          code: "REPO_PRIVATE_OR_NO_RELEASE",
          error: `无法匿名访问 GitHub 仓库 (${githubRepo}) 的 Release（仓库当前可能为 Private 私有状态，设为 Public 公开后即可一键自动拉取更新）。`,
        };
      }
      if (!listRes.ok) {
        return { ok: false, error: `GitHub Releases 接口返回 HTTP ${listRes.status}。` };
      }
      const list = await listRes.json();
      const first = Array.isArray(list) ? list.find((r) => r && !r.draft) : null;
      if (!first) {
        return { ok: false, code: "NO_RELEASE", error: "GitHub 仓库暂无已发布的 Release 版本。" };
      }
      return { ok: true, release: first };
    }

    if (!res.ok) {
      return { ok: false, error: `查询 GitHub 最新版本失败（HTTP ${res.status}）。` };
    }
    const release = await res.json();
    return { ok: true, release };
  }

  async function fetchMirrorUpdateManifest() {
    const origin = getGatewayOrigin?.() || "";
    if (!origin) return null;
    let url;
    try {
      url = validateMirrorDownloadUrl(new URL("/blushhub-update.json", origin).href);
    } catch {
      return null;
    }
    if (!url) return null;
    try {
      const res = await fetcher(url, {
        method: "GET",
        headers: { Accept: "application/json", "Cache-Control": "no-cache" },
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) return null;
      const json = await res.json();
      const ver = parseSemverParts(json?.version || json?.tag_name)?.normalized;
      const dlUrl = validateMirrorDownloadUrl(json?.downloadUrl || json?.url);
      if (!ver || !dlUrl) return null;
      const sha = extractSha256Digest(json?.sha256);
      if (!sha) return null;
      return {
        version: ver,
        releaseUrl: validateMirrorDownloadUrl(json?.releaseUrl) || `https://github.com/${githubRepo}/releases`,
        releaseNotes: typeof json?.notes === "string" ? json.notes.slice(0, 1200) : "",
        publishedAt: typeof json?.publishedAt === "string" ? json.publishedAt : null,
        asset: {
          name: typeof json?.fileName === "string" && json.fileName.endsWith(".exe")
            ? json.fileName
            : `BlushHub-Setup-${ver}.exe`,
          downloadUrl: dlUrl,
          sizeBytes: Number(json?.sizeBytes) || 0,
          sha256: sha,
          installerKind: json?.installerKind === "portable" ? "portable" : "nsis",
        },
      };
    } catch {
      return null;
    }
  }

  async function checkForUpdates() {
    if (state.phase === "checking" || state.phase === "downloading") {
      return { ok: true, status: { ...state } };
    }

    updateState({
      phase: "checking",
      error: null,
      message: "正在从 GitHub 检查最新版本…",
    });

    let candidate = null;
    let ghError = null;

    try {
      const gh = await fetchGithubLatestRelease();
      if (gh.ok && gh.release) {
        const parsedVer = parseSemverParts(gh.release.tag_name || gh.release.name);
        const asset = selectBestWindowsAsset(gh.release.assets);
        if (parsedVer) {
          candidate = {
            version: parsedVer.normalized,
            releaseUrl:
              validateMirrorDownloadUrl(gh.release.html_url) || `https://github.com/${githubRepo}/releases`,
            releaseNotes: typeof gh.release.body === "string" ? gh.release.body.trim().slice(0, 1200) : "",
            publishedAt: typeof gh.release.published_at === "string" ? gh.release.published_at : null,
            asset,
          };
        } else {
          ghError = "GitHub Release 版本号格式无法解析。";
        }
      } else {
        ghError = gh.error || "无法连接 GitHub Releases。";
      }
    } catch (err) {
      ghError =
        err instanceof Error && err.name === "TimeoutError"
          ? "连接 GitHub 超时，正在尝试镜像检查…"
          : "无法直连 GitHub API（可开启系统代理或配置站点镜像）。";
    }

    // Fallback to `<origin>/blushhub-update.json` if GitHub API was unreachable or repo is private
    if (!candidate) {
      const mirror = await fetchMirrorUpdateManifest();
      if (mirror) {
        candidate = mirror;
      }
    }

    if (!candidate) {
      const next = updateState({
        phase: "error",
        hasUpdate: false,
        error: ghError || "检查更新失败，请稍后重试。",
        message: "",
      });
      return { ok: false, error: next.error, status: next };
    }

    latestCandidate = candidate;
    const cmp = compareSemver(candidate.version, state.currentVersion);
    if (cmp <= 0) {
      const next = updateState({
        phase: "up-to-date",
        latestVersion: candidate.version,
        hasUpdate: false,
        releaseUrl: candidate.releaseUrl,
        releaseNotes: candidate.releaseNotes,
        publishedAt: candidate.publishedAt,
        assetName: candidate.asset?.name ?? null,
        assetSizeBytes: candidate.asset?.sizeBytes ?? 0,
        error: null,
        message: `当前已是最新版本（v${state.currentVersion}）。`,
      });
      return { ok: true, hasUpdate: false, status: next };
    }

    const next = updateState({
      phase: "available",
      latestVersion: candidate.version,
      hasUpdate: true,
      releaseUrl: candidate.releaseUrl,
      releaseNotes: candidate.releaseNotes,
      publishedAt: candidate.publishedAt,
      assetName: candidate.asset?.name ?? null,
      assetSizeBytes: candidate.asset?.sizeBytes ?? 0,
      error: null,
      message: `发现新版本 v${candidate.version}，点击即可自动下载并安装更新。`,
    });
    return { ok: true, hasUpdate: true, status: next };
  }

  async function downloadAndInstall({ interactive = false } = {}) {
    if (state.phase === "downloading" || state.phase === "installing") {
      return { ok: false, error: "更新正在下载或安装中，请稍候。" };
    }

    if (!latestCandidate) {
      const checked = await checkForUpdates();
      if (!checked.ok) return checked;
    }

    if (!latestCandidate || compareSemver(latestCandidate.version, state.currentVersion) <= 0) {
      return { ok: true, upToDate: true, status: { ...state } };
    }

    if (!latestCandidate.asset?.downloadUrl || process.platform !== "win32") {
      if (openExternal && latestCandidate.releaseUrl) {
        await openExternal(latestCandidate.releaseUrl);
        return { ok: true, openedBrowser: true, status: { ...state } };
      }
      return { ok: false, error: "该版本未附带 Windows 安装程序，请前往 GitHub Release 下载。" };
    }

    const asset = latestCandidate.asset;
    const ctrl = new AbortController();
    activeDownloadCtrl = ctrl;

    const dlDir = join(tmpdir(), "blushhub-self-update");
    await mkdir(dlDir, { recursive: true });
    const destFile = join(dlDir, `${Date.now()}-${asset.name.replace(/[^A-Za-z0-9._-]/g, "_")}`);

    updateState({
      phase: "downloading",
      percent: 0,
      downloadedBytes: 0,
      speedMBps: 0,
      error: null,
      message: `正在从 GitHub 下载 ${asset.name}…`,
    });

    try {
      const res = await fetcher(asset.downloadUrl, {
        method: "GET",
        redirect: "follow",
        headers: { "User-Agent": `BlushHub-Updater/${state.currentVersion}` },
        signal: ctrl.signal,
      });
      if (!res.ok || !res.body) {
        throw new Error(`下载更新包失败（HTTP ${res.status}）。`);
      }
      if (!validateMirrorDownloadUrl(res.url || asset.downloadUrl)) {
        void res.body.cancel?.().catch(() => {});
        throw new Error("更新包重定向地址未通过 HTTPS 安全校验。");
      }

      const totalBytes = Number(res.headers.get("content-length")) || asset.sizeBytes || 0;
      const hash = createHash("sha256");
      const writer = createWriteStream(destFile);
      const reader = res.body.getReader();

      let downloadedBytes = 0;
      let lastEmit = 0;
      const startedAt = Date.now();

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value?.byteLength) continue;
          const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          hash.update(buf);
          downloadedBytes += buf.byteLength;
          if (!writer.write(buf)) {
            await new Promise((r) => writer.once("drain", r));
          }
          const now = Date.now();
          if (now - lastEmit >= 200) {
            lastEmit = now;
            const elapsed = Math.max(0.2, (now - startedAt) / 1000);
            const speedMBps = downloadedBytes / (1024 * 1024) / elapsed;
            const percent = totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : null;
            updateState({
              phase: "downloading",
              percent,
              downloadedBytes,
              assetSizeBytes: totalBytes || asset.sizeBytes,
              speedMBps: Number(speedMBps.toFixed(2)),
              message: `正在下载 v${latestCandidate.version}：${(downloadedBytes / 1048576).toFixed(1)} MB${totalBytes > 0 ? ` / ${(totalBytes / 1048576).toFixed(1)} MB` : ""} (${speedMBps.toFixed(1)} MB/s)`,
            });
          }
        }
        await new Promise((resolveEnd, rejectEnd) => {
          writer.end((err) => (err ? rejectEnd(err) : resolveEnd()));
        });
      } catch (streamErr) {
        writer.destroy();
        await rm(destFile, { force: true }).catch(() => {});
        throw streamErr;
      }

      const actualSha256 = hash.digest("hex").toLowerCase();
      if (asset.sha256 && actualSha256 !== asset.sha256.toLowerCase()) {
        await rm(destFile, { force: true }).catch(() => {});
        throw new Error("更新安装包 SHA-256 校验未通过，已自动拦截并清理临时文件。");
      }

      downloadedFilePath = destFile;
      updateState({
        phase: "installing",
        percent: 100,
        downloadedBytes,
        message: `v${latestCandidate.version} 下载校验完成，正在退出并启动自动覆盖升级…`,
      });

      const installerArgs =
        asset.installerKind === "nsis" && !interactive
          ? ["/S", "--updated", "--force-run"]
          : [];

      quitAndInstall(downloadedFilePath, installerArgs);
      setTimeout(() => {
        onAppQuit();
      }, 250);

      return { ok: true, installing: true, status: { ...state } };
    } catch (err) {
      if (ctrl.signal.aborted) {
        const next = updateState({
          phase: latestCandidate ? "available" : "idle",
          percent: null,
          error: null,
          message: "已取消本次更新下载。",
        });
        return { ok: false, canceled: true, error: "已取消更新下载。", status: next };
      }
      const msg = err instanceof Error ? err.message : "下载或启动更新程序失败。";
      const next = updateState({
        phase: "error",
        percent: null,
        error: msg,
        message: "",
      });
      return { ok: false, error: msg, status: next };
    } finally {
      activeDownloadCtrl = null;
    }
  }

  function cancelDownload() {
    if (!activeDownloadCtrl) return { ok: false };
    activeDownloadCtrl.abort();
    return { ok: true };
  }

  async function openReleasePage() {
    const url = state.releaseUrl || `https://github.com/${githubRepo}/releases`;
    if (openExternal && validateMirrorDownloadUrl(url)) {
      await openExternal(url);
      return { ok: true };
    }
    return { ok: false, error: "无法打开 GitHub Release 页面。" };
  }

  return {
    getStatus: () => ({ ...state }),
    checkForUpdates,
    downloadAndInstall,
    cancelDownload,
    openReleasePage,
  };
}
