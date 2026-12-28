#!/usr/bin/env node
/**
 * tools/sync-installers.mjs fetches the latest official desktop client metadata
 * (version, official download URL, and official SHA-256) via `winget show`,
 * optionally downloads and verifies the installer binaries into `./installers/`
 * via atomic temporary files (never leaving partial `.msix`/`.exe` files), and
 * outputs a ready-to-publish `installers.json` manifest.
 */
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { fileExists } from "../desktop/app-file.mjs";
import {
  inferInstallerType,
  resolveWingetInstallerMetadata,
  verifyFileSha256,
} from "../desktop/tool-installer.mjs";

const PROJECT_ROOT = fileURLToPath(new URL("..", import.meta.url));
const DOWNLOAD_IDLE_TIMEOUT_MS = 45_000;

function parseArgs(argv) {
  const opts = {
    download: false,
    baseUrl: process.env.BLUSHHUB_MIRROR_BASE_URL || "",
    outDir: join(PROJECT_ROOT, "installers"),
    outFile: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--download") {
      opts.download = true;
    } else if (arg === "--base-url" && argv[i + 1]) {
      opts.baseUrl = argv[++i].trim().replace(/\/+$/, "");
    } else if (arg === "--out-dir" && argv[i + 1]) {
      opts.outDir = resolve(argv[++i]);
    } else if (arg === "--out-file" && argv[i + 1]) {
      opts.outFile = resolve(argv[++i]);
    }
  }
  return opts;
}

async function computeFileSha256(filePath) {
  const hash = createHash("sha256");
  await new Promise((res, rej) => {
    const rs = createReadStream(filePath);
    rs.on("data", (chunk) => hash.update(chunk));
    rs.on("error", rej);
    rs.on("end", res);
  });
  return hash.digest("hex").toLowerCase();
}

async function downloadAndVerify(url, destPath, expectedSha256) {
  if (await fileExists(destPath)) {
    if (expectedSha256) {
      const check = await verifyFileSha256(destPath, expectedSha256);
      if (check.ok) {
        console.log(`  [已缓存且 SHA-256 校验通过] ${basename(destPath)}`);
        return;
      }
      await rm(destPath, { force: true }).catch(() => {});
    }
  }

  console.log(`  [开始下载] ${url}`);
  const ctrl = new AbortController();
  let idleTimer = null;
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => ctrl.abort(), DOWNLOAD_IDLE_TIMEOUT_MS);
    idleTimer.unref?.();
  };
  const clearIdle = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  // Write to a non-discoverable sibling temporary suffix so interrupted downloads can never be scanned or published.
  const tmpPath = `${destPath}.downloading-${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
  try {
    resetIdle();
    const res = await fetch(url, { redirect: "follow", signal: ctrl.signal });
    resetIdle();
    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status} when downloading ${url}`);
    }
    const total = Number(res.headers.get("content-length")) || 0;
    const hash = createHash("sha256");
    let received = 0;
    let lastPrint = 0;

    const inspector = new Transform({
      transform(chunk, _encoding, callback) {
        resetIdle();
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        hash.update(buf);
        received += buf.byteLength;
        const now = Date.now();
        if (now - lastPrint >= 500) {
          lastPrint = now;
          const pct = total > 0 ? `${Math.round((received / total) * 100)}%` : `${(received / 1048576).toFixed(1)} MB`;
          process.stdout.write(`\r  进度: ${pct} (${(received / 1048576).toFixed(1)} MB)   `);
        }
        callback(null, buf);
      },
    });

    const ws = createWriteStream(tmpPath, { flags: "wx" });
    await pipeline(Readable.fromWeb(res.body), inspector, ws, { signal: ctrl.signal });
    clearIdle();
    process.stdout.write("\n");

    if (total > 0 && received !== total) {
      throw new Error(`Incomplete download for ${basename(destPath)}: expected ${total} bytes, got ${received}`);
    }
    const actual = hash.digest("hex").toLowerCase();
    if (expectedSha256 && actual !== expectedSha256.toLowerCase()) {
      throw new Error(`SHA-256 mismatch for ${basename(destPath)}: expected ${expectedSha256}, got ${actual}`);
    }
    await rename(tmpPath, destPath);
    console.log(`  [下载完成并校验通过] ${basename(destPath)} (SHA-256: ${actual})`);
  } catch (err) {
    clearIdle();
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  await mkdir(opts.outDir, { recursive: true });

  const wingetCandidate = join(
    process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"),
    "Microsoft",
    "WindowsApps",
    "winget.exe",
  );
  const wingetPath = (await fileExists(wingetCandidate)) ? wingetCandidate : "winget.exe";

  const targets = [
    { id: "claude", wingetId: "Anthropic.Claude", prefix: "Claude-Setup", installerType: "exe" },
    { id: "antigravity", wingetId: "Google.Antigravity", prefix: "Antigravity-Setup", installerType: "nsis" },
  ];

  const packages = {};

  for (const t of targets) {
    console.log(`正在从 winget 查询 ${t.wingetId} 官方最新版本与 SHA-256…`);
    const meta = await resolveWingetInstallerMetadata(wingetPath, t.wingetId);
    if (!meta?.url || !meta?.sha256) {
      console.warn(`  [警告] 未能解析 ${t.wingetId} 的直链或 SHA-256，已跳过。`);
      continue;
    }
    const safeVer = (meta.version || "latest").replace(/[^0-9a-zA-Z._-]/g, "_");
    const fileName = `${t.prefix}-${safeVer}-x64.exe`;
    const destPath = join(opts.outDir, fileName);

    if (opts.download) {
      await downloadAndVerify(meta.url, destPath, meta.sha256);
    }

    packages[t.id] = {
      version: meta.version || "latest",
      fileName,
      url: opts.baseUrl ? `${opts.baseUrl}/${fileName}` : meta.url,
      upstreamUrl: meta.url,
      sha256: meta.sha256,
      installerType: t.installerType,
    };
  }

  const CODEX_OFFICIAL_MSIX_URL = "https://persistent.oaistatic.com/codex-app-prod/ChatGPT-x64.msix";
  let codexRemoteVersion = "";
  try {
    const head = await fetch(CODEX_OFFICIAL_MSIX_URL, { method: "HEAD", signal: AbortSignal.timeout(10_000) });
    if (head.ok) {
      codexRemoteVersion = (head.headers.get("x-ms-meta-package_version") || "").trim();
    }
  } catch {}

  if (opts.download) {
    const codexVerTag = (codexRemoteVersion || "latest").replace(/[^0-9a-zA-Z._-]/g, "_");
    const codexDest = join(opts.outDir, `OpenAI.Codex-${codexVerTag}-x64.msix`);
    await downloadAndVerify(CODEX_OFFICIAL_MSIX_URL, codexDest, null);
  }

  const files = await readdir(opts.outDir);
  const codexLocal = files
    .filter((f) => /^(?:openai\.codex|codex|chatgpt).*\.(?:msixbundle|msix|exe)$/i.test(f))
    .sort()
    .pop();
  if (codexLocal) {
    const fullCodex = join(opts.outDir, codexLocal);
    const sha256 = await computeFileSha256(fullCodex);
    const verMatch = /(\d+\.\d+\.\d+(?:\.\d+)?)/.exec(codexLocal);
    const version = verMatch?.[1] || codexRemoteVersion || "latest";
    packages.codex = {
      version,
      fileName: codexLocal,
      url: opts.baseUrl ? `${opts.baseUrl}/${codexLocal}` : CODEX_OFFICIAL_MSIX_URL,
      upstreamUrl: CODEX_OFFICIAL_MSIX_URL,
      sha256,
      installerType: inferInstallerType(codexLocal),
    };
    console.log(`已识别本地 Codex 离线包: ${codexLocal} (SHA-256: ${sha256})`);
  } else if (codexRemoteVersion) {
    packages.codex = {
      version: codexRemoteVersion,
      fileName: `OpenAI.Codex-${codexRemoteVersion}-x64.msix`,
      url: CODEX_OFFICIAL_MSIX_URL,
      upstreamUrl: CODEX_OFFICIAL_MSIX_URL,
      installerType: "msix",
    };
    console.log(`已写入 OpenAI 官方 Codex MSIX 直链: v${codexRemoteVersion}`);
  }

  const manifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    packages,
  };

  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestPath = opts.outFile || join(opts.outDir, "installers.json");
  await writeFile(manifestPath, manifestJson, "utf8");
  const builtinManifestPath = join(PROJECT_ROOT, "desktop", "default-installers.json");
  await writeFile(builtinManifestPath, manifestJson, "utf8");
  console.log(`\n清单已生成: ${manifestPath}`);
  console.log(`内置兜底清单已同步: ${builtinManifestPath}`);
}

main().catch((err) => {
  console.error("同步安装包清单失败:", err instanceof Error ? err.message : err);
  process.exit(1);
});
