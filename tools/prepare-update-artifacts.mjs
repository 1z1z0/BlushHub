#!/usr/bin/env node
/**
 * tools/prepare-update-artifacts.mjs extracts the packaged `resources/app.asar`
 * from `dist/win-unpacked/` into `dist/BlushHub-App-<version>-e<major>.asar`,
 * verifies its ASAR header, computes SHA-256 digests and exact byte sizes for
 * both the NSIS Setup installer and the lightweight ASAR hot-update bundle, and
 * emits a ready-to-publish `dist/blushhub-update.json` manifest (supporting
 * China-direct mirrors + GitHub Releases fallback).
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_GITHUB_REPO,
  DEFAULT_UPDATE_MIRROR_ORIGIN,
  parseElectronMajor,
  verifyAsarHeader,
} from "../desktop/app-updater.mjs";

const PROJECT_ROOT = fileURLToPath(new URL("..", import.meta.url));

function parseArgs(argv) {
  const opts = {
    distDir: join(PROJECT_ROOT, "dist"),
    mirrorBaseUrl: (
      process.env.BLUSHHUB_UPDATE_MIRROR_BASE_URL ||
      `${DEFAULT_UPDATE_MIRROR_ORIGIN}/downloads`
    ).replace(/\/+$/, ""),
    githubRepo: process.env.BLUSHHUB_GITHUB_REPO || DEFAULT_GITHUB_REPO,
    notes: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dist-dir" && argv[i + 1]) {
      opts.distDir = resolve(argv[++i]);
    } else if (arg === "--mirror-base-url" && argv[i + 1]) {
      opts.mirrorBaseUrl = argv[++i].trim().replace(/\/+$/, "");
    } else if (arg === "--github-repo" && argv[i + 1]) {
      opts.githubRepo = argv[++i].trim();
    } else if (arg === "--notes" && argv[i + 1]) {
      opts.notes = argv[++i].trim();
    }
  }
  return opts;
}

async function computeFileDigest(filePath) {
  const st = await stat(filePath);
  const hash = createHash("sha256");
  await new Promise((res, rej) => {
    const rs = createReadStream(filePath);
    rs.on("data", (chunk) => hash.update(chunk));
    rs.on("error", rej);
    rs.on("end", res);
  });
  return {
    sizeBytes: st.size,
    sha256: hash.digest("hex").toLowerCase(),
  };
}

async function resolveElectronVersion(pkg) {
  try {
    const installedPkg = JSON.parse(
      await readFile(join(PROJECT_ROOT, "node_modules", "electron", "package.json"), "utf8"),
    );
    if (typeof installedPkg.version === "string" && installedPkg.version.trim()) {
      return installedPkg.version.trim();
    }
  } catch {
    // Fall back to declared devDependencies range when node_modules/electron is absent.
  }
  const declared = String(pkg.devDependencies?.electron || pkg.dependencies?.electron || "").trim();
  const match = /(\d+\.\d+\.\d+)/.exec(declared);
  return match ? match[1] : "";
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(await readFile(join(PROJECT_ROOT, "package.json"), "utf8"));
  const version = String(pkg.version || "").trim().replace(/^[vV]/, "");
  if (!version) {
    throw new Error("Missing version in package.json");
  }

  const electronVersion = await resolveElectronVersion(pkg);
  const electronMajor = parseElectronMajor(electronVersion);
  if (!electronMajor) {
    throw new Error(`Unable to determine Electron major version from "${electronVersion}"`);
  }

  const unpackedAsar = join(opts.distDir, "win-unpacked", "resources", "app.asar");
  const asarFileName = `BlushHub-App-${version}-e${electronMajor}.asar`;
  const distAsarPath = join(opts.distDir, asarFileName);

  const headerCheck = await verifyAsarHeader(unpackedAsar);
  if (!headerCheck.ok) {
    throw new Error(`Packaged app.asar failed header validation: ${headerCheck.error}`);
  }
  await copyFile(unpackedAsar, distAsarPath);
  const asarDigest = await computeFileDigest(distAsarPath);

  const setupFileName = `BlushHub-Setup-${version}.exe`;
  const distSetupPath = join(opts.distDir, setupFileName);
  let setupDigest = null;
  try {
    setupDigest = await computeFileDigest(distSetupPath);
  } catch {
    // Allow running in --dir mode when only win-unpacked/resources/app.asar exists.
  }

  const ghReleaseBase = `https://github.com/${opts.githubRepo}/releases/download/v${version}`;
  const today = new Date().toISOString().slice(0, 10);

  const updateManifest = {
    version: `v${version}`,
    publishedAt: today,
    fileName: setupFileName,
    ...(setupDigest
      ? {
          downloadUrl: `${opts.mirrorBaseUrl}/${setupFileName}`,
          setup_mirror_url: `${opts.mirrorBaseUrl}/${setupFileName}`,
          setup_url: `${ghReleaseBase}/${setupFileName}`,
          sizeBytes: setupDigest.sizeBytes,
          sha256: setupDigest.sha256,
          installerKind: "nsis",
        }
      : {}),
    asar_file_name: asarFileName,
    asar_mirror_url: `${opts.mirrorBaseUrl}/${asarFileName}`,
    asar_url: `${ghReleaseBase}/${asarFileName}`,
    asar_size_bytes: asarDigest.sizeBytes,
    asar_sha256: asarDigest.sha256,
    asar_electron_version: electronVersion,
    asar_electron_major: electronMajor,
    releaseUrl: `https://github.com/${opts.githubRepo}/releases/tag/v${version}`,
    ...(opts.notes ? { notes: opts.notes } : {}),
  };

  const manifestOutPath = join(opts.distDir, "blushhub-update.json");
  await writeFile(manifestOutPath, `${JSON.stringify(updateManifest, null, 2)}\n`, "utf8");

  console.log(`[prepare-update-artifacts] ASAR: ${asarFileName} (${(asarDigest.sizeBytes / 1048576).toFixed(2)} MB, sha256=${asarDigest.sha256})`);
  if (setupDigest) {
    console.log(`[prepare-update-artifacts] NSIS: ${setupFileName} (${(setupDigest.sizeBytes / 1048576).toFixed(2)} MB, sha256=${setupDigest.sha256})`);
  }
  console.log(`[prepare-update-artifacts] Manifest written to ${manifestOutPath}`);
}

main().catch((err) => {
  console.error(`[prepare-update-artifacts] ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
