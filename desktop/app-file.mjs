/**
 * app-file.mjs provides atomic temporary-file replacement and backup snapshot
 * helpers for BlushHub's own userData files and user-home CLI config files.
 *
 * Writing to a sibling `.tmp` file with restrictive permissions and renaming
 * into place prevents truncated JSON/TOML files if a process crashes mid-write.
 */
import { randomBytes } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * writeAtomicFile writes `content` (string or Buffer) to `filePath` via an
 * exclusive temporary file in the same directory and atomically renames it.
 */
export async function writeAtomicFile(filePath, content, { mode = 0o600, dirMode = 0o700 } = {}) {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: dirMode });
  const tempPath = join(dir, `.blushhub-${randomBytes(8).toString("hex")}.tmp`);
  try {
    if (Buffer.isBuffer(content)) {
      await writeFile(tempPath, content, { mode, flag: "wx", flush: true });
    } else {
      await writeFile(tempPath, String(content), { encoding: "utf8", mode, flag: "wx", flush: true });
    }
    await rename(tempPath, filePath);
  } finally {
    await rm(tempPath, { force: true }).catch(() => {});
  }
}

/**
 * readTextIfExists returns UTF-8 file contents or `null` when the file is absent.
 */
export async function readTextIfExists(filePath, maxBytes = 512 * 1024) {
  try {
    const stat = await lstat(filePath);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * fileExists reports whether a regular file or symlink exists at `filePath`.
 */
export async function fileExists(filePath) {
  try {
    await lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * createBackupSnapshot saves the before-state of each target file (whether it
 * existed and its raw bytes copied into `backupRoot/<client>/<stamp>/`) so a
 * subsequent restore can either put back the exact original file or remove a
 * newly created file cleanly.
 */
export async function createBackupSnapshot(backupRoot, clientId, targetFiles, extraMeta = {}) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const snapshotDir = join(backupRoot, clientId, stamp);
  await mkdir(snapshotDir, { recursive: true, mode: 0o700 });

  const entries = [];
  for (const [index, targetPath] of targetFiles.entries()) {
    const existed = await fileExists(targetPath);
    const slotName = `file-${index}.bak`;
    if (existed) {
      await copyFile(targetPath, join(snapshotDir, slotName));
    }
    entries.push({
      targetPath,
      existed,
      backupFile: existed ? slotName : null,
    });
  }

  const manifest = {
    version: 1,
    clientId,
    createdAt: new Date().toISOString(),
    snapshotDir,
    entries,
    extraMeta,
  };
  await writeAtomicFile(join(snapshotDir, "manifest.json"), JSON.stringify(manifest, null, 2));
  await writeAtomicFile(join(backupRoot, clientId, "latest.json"), JSON.stringify(manifest, null, 2));
  return manifest;
}

/**
 * loadLatestBackupManifest reads `<backupRoot>/<clientId>/latest.json`, or returns null.
 */
export async function loadLatestBackupManifest(backupRoot, clientId) {
  const raw = await readTextIfExists(join(backupRoot, clientId, "latest.json"));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.entries) || typeof parsed.snapshotDir !== "string") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * restoreLatestBackup restores every tracked file from the latest snapshot for
 * `clientId` (deleting files that did not exist prior to import) and returns
 * the restored manifest.
 */
export async function restoreLatestBackup(backupRoot, clientId) {
  const manifest = await loadLatestBackupManifest(backupRoot, clientId);
  if (!manifest) {
    throw new Error("未找到可还原的备份记录。");
  }
  for (const entry of manifest.entries) {
    if (!entry || typeof entry.targetPath !== "string") continue;
    if (entry.existed && entry.backupFile) {
      const sourcePath = join(manifest.snapshotDir, entry.backupFile);
      const bytes = await readFile(sourcePath);
      await writeAtomicFile(entry.targetPath, bytes);
    } else {
      await rm(entry.targetPath, { force: true }).catch(() => {});
    }
  }
  // Remove latest pointer after restoring; if older timestamped folders exist, promote the newest remaining one.
  await rm(manifest.snapshotDir, { recursive: true, force: true }).catch(() => {});
  const clientDir = join(backupRoot, clientId);
  await rm(join(clientDir, "latest.json"), { force: true }).catch(() => {});
  try {
    const remaining = (await readdir(clientDir, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .reverse();
    for (const folder of remaining) {
      const candidateRaw = await readTextIfExists(join(clientDir, folder, "manifest.json"));
      if (candidateRaw) {
        await writeAtomicFile(join(clientDir, "latest.json"), candidateRaw);
        break;
      }
    }
  } catch {
    // Ignore directory scan errors when no previous snapshots remain.
  }
  return manifest;
}
