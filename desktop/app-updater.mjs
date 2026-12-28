/**
 * app-updater.mjs checks GitHub Releases (with optional `<origin>/blushhub-update.json`
 * domestic mirror fallback) for newer BlushHub versions, downloads the latest
 * `BlushHub-Setup-*.exe` installer with streaming byte/percentage progress,
 * stall timeout, mandatory SHA-256 & size verification, and safe spawn-verified
 * self-upgrade & restart.
 */
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { validateMirrorDownloadUrl } from "./tool-installer.mjs";

export const DEFAULT_GITHUB_REPO = "1z1z0/BlushHub";
export const DEFAULT_UPDATE_MIRROR_ORIGIN = "https://blushapi.com";
export const PUBLIC_UPDATE_CDN_BASES = Object.freeze([
  "https://fastly.jsdelivr.net/gh",
  "https://testingcf.jsdelivr.net/gh",
]);
const CHECK_TIMEOUT_MS = 10_000;
const DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS = 30_000;
const MAX_UPDATE_BYTES = 512 * 1024 * 1024;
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

function comparePrerelease(a, b) {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  const partsA = a.split(".");
  const partsB = b.split(".");
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i += 1) {
    const segA = partsA[i];
    const segB = partsB[i];
    if (segA === undefined) return -1;
    if (segB === undefined) return 1;
    if (segA === segB) continue;
    const numA = /^\d+$/.test(segA);
    const numB = /^\d+$/.test(segB);
    if (numA && numB) {
      const diff = Number(segA) - Number(segB);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (numA !== numB) {
      return numA ? -1 : 1;
    } else {
      return segA > segB ? 1 : -1;
    }
  }
  return 0;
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

  return comparePrerelease(pa.prerelease, pb.prerelease);
}

function extractSha256Digest(rawDigest) {
  if (typeof rawDigest !== "string") return null;
  const trimmed = rawDigest.trim();
  if (SHA256_HEX_RE.test(trimmed)) return trimmed.toLowerCase();
  const prefixed = /^sha256:([0-9a-fA-F]{64})$/i.exec(trimmed);
  return prefixed ? prefixed[1].toLowerCase() : null;
}

function defaultQuitAndInstall(exePath, args) {
  return new Promise((resolveSpawn, rejectSpawn) => {
    let settled = false;
    let child;
    try {
      child = spawn(exePath, args, {
        detached: true,
        stdio: "ignore",
      });
    } catch (err) {
      rejectSpawn(err);
      return;
    }
    const onError = (err) => {
      if (settled) return;
      settled = true;
      rejectSpawn(err);
    };
    child.on("error", onError);
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      try {
        child.unref();
      } catch {
        // Ignore unref errors on already-detached handles.
      }
      resolveSpawn();
    });
  });
}

export function selectBestWindowsAsset(assets = []) {
  if (!Array.isArray(assets)) return null;
  const valid = assets
    .filter(
      (item) =>
        item &&
        typeof item.name === "string" &&
        typeof item.browser_download_url === "string" &&
        item.name.toLowerCase().endsWith(".exe") &&
        !item.name.toLowerCase().includes("__uninstaller") &&
        validateMirrorDownloadUrl(item.browser_download_url),
    )
    .map((item) => ({
      name: item.name,
      downloadUrl: item.browser_download_url,
      sizeBytes: Number.isSafeInteger(Number(item.size)) && Number(item.size) > 0 ? Number(item.size) : 0,
      sha256: extractSha256Digest(item.digest || item.sha256),
      installerKind: /setup/i.test(item.name) ? "nsis" : "portable",
    }));
  if (valid.length === 0) return null;

  // Prefer verified assets (with valid SHA-256 digest), and among those prefer NSIS Setup.
  const verified = valid.filter((a) => Boolean(a.sha256));
  const pool = verified.length > 0 ? verified : valid;
  const setupExe = pool.find((a) => a.installerKind === "nsis");
  return setupExe ?? pool.find((a) => /portable/i.test(a.name)) ?? pool[0];
}

export function createAppUpdater({
  currentVersion,
  githubRepo = process.env.BLUSHHUB_GITHUB_REPO || DEFAULT_GITHUB_REPO,
  getGatewayOrigin = () => "https://blushapi.com",
  fetcher = globalThis.fetch,
  openExternal,
  quitAndInstall = defaultQuitAndInstall,
  onAppQuit = () => {},
  onStatusChange = () => {},
  downloadIdleTimeoutMs = DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS,
}) {
  let state = {
    phase: "idle", // idle | checking | available | up-to-date | downloading | ready | installing | error
    source: null, // "github" | "mirror" | null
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

  function parseManifestCandidate(json, { source = "mirror" } = {}) {
    if (!json || typeof json !== "object" || Array.isArray(json)) return null;
    const ver = parseSemverParts(json.version || json.tag_name)?.normalized;
    const rawPrimaryUrl = json.downloadUrl || json.url || json.setup_mirror_url || json.setup_url || json.setupUrl;
    const rawFallbackUrl =
      json.setup_mirror_url && (json.setup_url || json.setupUrl) ? json.setup_url || json.setupUrl : null;
    const dlUrl = validateMirrorDownloadUrl(rawPrimaryUrl);
    if (!ver || !dlUrl) return null;
    const fallbackUrl = rawFallbackUrl ? validateMirrorDownloadUrl(rawFallbackUrl) : null;
    const sha = extractSha256Digest(json.sha256 || json.setup_sha256 || json.setupSha256);
    if (!sha) return null;
    const rawSize = Number(json.sizeBytes ?? json.setup_size_bytes ?? json.setupSizeBytes);
    const sizeBytes = Number.isSafeInteger(rawSize) && rawSize > 0 ? rawSize : 0;
    const rawFileName = typeof json.fileName === "string" ? json.fileName : "";
    const fileName =
      rawFileName.endsWith(".exe") && !/[\\/:"*?<>|]/.test(rawFileName)
        ? rawFileName
        : `BlushHub-Setup-${ver}.exe`;
    const fallbackReleaseUrl = `https://github.com/${githubRepo}/releases/tag/v${ver}`;
    const downloadUrls = fallbackUrl && fallbackUrl !== dlUrl ? [dlUrl, fallbackUrl] : [dlUrl];
    return {
      source,
      version: ver,
      releaseUrl: validateMirrorDownloadUrl(json.releaseUrl) || fallbackReleaseUrl,
      releaseNotes: typeof json.notes === "string" ? json.notes.slice(0, 1200) : "",
      publishedAt:
        typeof json.publishedAt === "string"
          ? json.publishedAt
          : typeof json.updated_at === "string"
            ? json.updated_at
            : null,
      asset: {
        name: fileName,
        downloadUrl: dlUrl,
        downloadUrls,
        sizeBytes,
        sha256: sha,
        installerKind: json.installerKind === "portable" ? "portable" : "nsis",
      },
    };
  }

  async function fetchManifestUrl(rawUrl, { source = "mirror", sameOrigin = false } = {}) {
    let url;
    try {
      url = validateMirrorDownloadUrl(rawUrl);
    } catch {
      return null;
    }
    if (!url) return null;
    try {
      const res = await fetcher(url, {
        method: "GET",
        redirect: sameOrigin ? "error" : "follow",
        headers: { Accept: "application/json", "Cache-Control": "no-cache" },
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) return null;
      if (sameOrigin && res.url && new URL(res.url).origin !== new URL(url).origin) return null;
      const contentType = (res.headers.get("content-type") || "").toLowerCase();
      if (contentType.includes("text/html")) return null;
      const json = await res.json();
      return parseManifestCandidate(json, { source });
    } catch {
      return null;
    }
  }

  async function fetchMirrorUpdateManifest() {
    const candidates = [];
    const origin = getGatewayOrigin?.() || "";
    if (origin) {
      try {
        candidates.push({ url: new URL("/blushhub-update.json", origin).href, source: "mirror", sameOrigin: true });
        candidates.push({ url: new URL("/downloads/blushhub.json", origin).href, source: "mirror", sameOrigin: true });
      } catch {
        // Ignore invalid origin and continue to public CDN fallback.
      }
    }
    for (const cdnBase of PUBLIC_UPDATE_CDN_BASES) {
      candidates.push({
        url: `${cdnBase}/${githubRepo}@main/installers/blushhub-web.json`,
        source: "mirror",
        sameOrigin: false,
      });
    }
    for (const entry of candidates) {
      const parsed = await fetchManifestUrl(entry.url, { source: entry.source, sameOrigin: entry.sameOrigin });
      if (parsed) return parsed;
    }
    return null;
  }

  async function checkForUpdates() {
    if (state.phase === "checking" || state.phase === "downloading" || state.phase === "installing") {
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
            source: "github",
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
      source: candidate.source || "github",
      latestVersion: candidate.version,
      hasUpdate: true,
      releaseUrl: candidate.releaseUrl,
      releaseNotes: candidate.releaseNotes,
      publishedAt: candidate.publishedAt,
      assetName: candidate.asset?.name ?? null,
      assetSizeBytes: candidate.asset?.sizeBytes ?? 0,
      error: null,
      message: candidate.asset?.sha256
        ? `发现新版本 v${candidate.version}，点击即可自动下载校验并安装更新。`
        : `发现新版本 v${candidate.version}（缺少 SHA-256 摘要，请前往 GitHub 发行页核验后手动下载）。`,
    });
    return { ok: true, hasUpdate: true, status: next };
  }

  async function downloadAndInstall({ interactive = false } = {}) {
    if (activeDownloadCtrl || state.phase === "downloading" || state.phase === "installing") {
      return { ok: false, error: "更新正在下载或安装中，请稍候。" };
    }

    if (!latestCandidate) {
      const checked = await checkForUpdates();
      if (!checked.ok) return checked;
    }

    if (activeDownloadCtrl || state.phase === "downloading" || state.phase === "installing") {
      return { ok: false, error: "更新正在下载或安装中，请稍候。" };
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
    if (!asset.sha256 || !SHA256_HEX_RE.test(asset.sha256)) {
      const msg = "该更新包缺少有效的 SHA-256 完整性校验摘要，为保证安全已拒绝自动安装，请前往 GitHub 发行页手动下载。";
      const next = updateState({ phase: "error", percent: null, error: msg, message: "" });
      return { ok: false, error: msg, status: next };
    }

    // Acquire lock synchronously BEFORE any await (including mkdir) so concurrent calls can never double-launch!
    const ctrl = new AbortController();
    activeDownloadCtrl = ctrl;
    let timedOut = false;
    let idleTimer = null;

    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (downloadIdleTimeoutMs > 0) {
        idleTimer = setTimeout(() => {
          timedOut = true;
          ctrl.abort();
        }, downloadIdleTimeoutMs);
        idleTimer.unref?.();
      }
    };
    const clearIdleTimer = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    updateState({
      phase: "downloading",
      source: latestCandidate.source || "github",
      percent: 0,
      downloadedBytes: 0,
      speedMBps: 0,
      error: null,
      message: `正在从${latestCandidate.source === "mirror" ? " BlushAPI 官方镜像" : " GitHub"}下载 ${asset.name}…`,
    });

    let destFile = "";
    try {
      const dlDir = join(tmpdir(), "blushhub-self-update");
      await mkdir(dlDir, { recursive: true });
      const safeName = asset.name.replace(/[^A-Za-z0-9._-]/g, "_");
      destFile = join(dlDir, `${Date.now()}-${randomBytes(4).toString("hex")}-${safeName}`);

      resetIdleTimer();
      const candidateUrls = Array.isArray(asset.downloadUrls) && asset.downloadUrls.length > 0
        ? asset.downloadUrls
        : [asset.downloadUrl];
      let res = null;
      let lastFetchErr = null;
      for (const candidateUrl of candidateUrls) {
        if (ctrl.signal.aborted) break;
        resetIdleTimer();
        try {
          const attempt = await fetcher(candidateUrl, {
            method: "GET",
            redirect: "follow",
            headers: { "User-Agent": `BlushHub-Updater/${state.currentVersion}` },
            signal: ctrl.signal,
          });
          if (attempt.ok && attempt.body) {
            res = attempt;
            break;
          }
          void attempt.body?.cancel?.().catch(() => {});
          lastFetchErr = new Error(`下载更新包失败（HTTP ${attempt.status}）。`);
        } catch (fetchErr) {
          lastFetchErr = fetchErr;
        }
      }
      resetIdleTimer();
      if (!res || !res.ok || !res.body) {
        throw lastFetchErr || new Error("下载更新包失败。");
      }
      if (!validateMirrorDownloadUrl(res.url || asset.downloadUrl)) {
        void res.body.cancel?.().catch(() => {});
        throw new Error("更新包重定向地址未通过 HTTPS 安全校验。");
      }

      const headerContentLength = Number(res.headers.get("content-length")) || 0;
      const totalBytes = headerContentLength || asset.sizeBytes || 0;
      if (totalBytes > MAX_UPDATE_BYTES) {
        void res.body.cancel?.().catch(() => {});
        throw new Error("更新包体积超过安全上限，已中止下载。");
      }
      if (asset.sizeBytes > 0 && headerContentLength > 0 && headerContentLength !== asset.sizeBytes) {
        void res.body.cancel?.().catch(() => {});
        throw new Error("更新包文件大小与发布清单不一致，已中止下载。");
      }

      const maxAllowedBytes = totalBytes > 0 ? totalBytes : MAX_UPDATE_BYTES;
      const hash = createHash("sha256");
      let downloadedBytes = 0;
      let lastEmit = 0;
      const startedAt = Date.now();

      const inspector = new Transform({
        transform(chunk, _encoding, callback) {
          resetIdleTimer();
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          downloadedBytes += buf.byteLength;
          if (downloadedBytes > maxAllowedBytes) {
            callback(new Error("更新安装包实际字节数超出声明大小，已中止下载。"));
            return;
          }
          hash.update(buf);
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
          callback(null, buf);
        },
      });

      const writer = createWriteStream(destFile, { flags: "wx", mode: 0o600 });
      try {
        const nodeReadable = Readable.fromWeb(res.body);
        await pipeline(nodeReadable, inspector, writer, { signal: ctrl.signal });
      } catch (streamErr) {
        try {
          await res.body.cancel?.();
        } catch {}
        if (destFile) await rm(destFile, { force: true }).catch(() => {});
        throw streamErr;
      } finally {
        clearIdleTimer();
      }

      if (ctrl.signal.aborted) {
        await rm(destFile, { force: true }).catch(() => {});
        throw new Error("已取消更新下载。");
      }

      if (headerContentLength > 0 && downloadedBytes !== headerContentLength) {
        await rm(destFile, { force: true }).catch(() => {});
        throw new Error("更新包下载不完整，已自动清理临时文件，请重试。");
      }
      if (asset.sizeBytes > 0 && downloadedBytes !== asset.sizeBytes) {
        await rm(destFile, { force: true }).catch(() => {});
        throw new Error("更新安装包体积与官方发布记录不一致，已自动拦截并清理临时文件。");
      }

      const actualSha256 = hash.digest("hex").toLowerCase();
      if (actualSha256 !== asset.sha256.toLowerCase()) {
        await rm(destFile, { force: true }).catch(() => {});
        throw new Error("更新安装包 SHA-256 校验未通过，已自动拦截并清理临时文件。");
      }

      // Final abort check right before launching the installer.
      if (ctrl.signal.aborted) {
        await rm(destFile, { force: true }).catch(() => {});
        throw new Error("已取消更新下载。");
      }

      downloadedFilePath = destFile;
      updateState({
        phase: "installing",
        percent: 100,
        downloadedBytes,
        message: `v${latestCandidate.version} 下载校验完成，正在启动自动覆盖升级…`,
      });

      const installerArgs =
        asset.installerKind === "nsis" && !interactive
          ? ["/S", "--updated", "--force-run"]
          : [];

      try {
        await Promise.resolve(quitAndInstall(downloadedFilePath, installerArgs));
      } catch (spawnErr) {
        const reason = spawnErr instanceof Error ? spawnErr.message : "无法启动更新安装程序。";
        throw new Error(`无法启动更新安装程序（可能被系统权限或安全软件拦截）：${reason}`);
      }

      setTimeout(() => {
        onAppQuit();
      }, 250);

      return { ok: true, installing: true, status: { ...state } };
    } catch (err) {
      clearIdleTimer();
      if (timedOut) {
        const msg = "更新包下载长时间无响应（已超时），请检查网络或代理后重试。";
        const next = updateState({ phase: "error", percent: null, error: msg, message: "" });
        return { ok: false, error: msg, status: next };
      }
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
      clearIdleTimer();
      if (activeDownloadCtrl === ctrl) {
        activeDownloadCtrl = null;
      }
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
