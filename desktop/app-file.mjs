/**
 * app-file.mjs provides atomic temporary-file replacement, strict config file
 * reading (distinguishing ENOENT from oversized/symlink/unreadable files), and
 * verified backup snapshot & restore helpers for BlushHub's own userData files
 * and user-home CLI/IDE config files.
 */
import { createHash, randomBytes } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export const DEFAULT_CONFIG_MAX_BYTES = 8 * 1024 * 1024;

export function stripUtf8Bom(text) {
  if (typeof text !== "string") return "";
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function sha256Hex(content) {
  return createHash("sha256")
    .update(Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8"))
    .digest("hex");
}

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
 * readExistingTextStrict reads a regular UTF-8 file and treats ONLY ENOENT as
 * absence (`{ exists: false, text: null }`). Symlinks, directories, oversized
 * files, and I/O permission errors throw explicit errors so callers never
 * silently treat existing user data as empty.
 */
export async function readExistingTextStrict(
  filePath,
  { maxBytes = DEFAULT_CONFIG_MAX_BYTES, stripBom = true, label = filePath } = {},
) {
  let stat;
  try {
    stat = await lstat(filePath);
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return { exists: false, text: null, size: 0 };
    }
    throw new Error(`无法读取配置文件 ${label}：${error instanceof Error ? error.message : String(error)}`);
  }

  if (stat.isSymbolicLink()) {
    throw new Error(`配置文件 ${label} 是符号链接，为防止误覆盖链接目标已中止操作。`);
  }
  if (!stat.isFile()) {
    throw new Error(`配置文件路径 ${label} 不是普通文件，已中止操作。`);
  }
  if (stat.size > maxBytes) {
    const limitMb = (maxBytes / (1024 * 1024)).toFixed(1);
    throw new Error(`配置文件 ${label} 体积超过安全上限（${limitMb} MB），为防止数据丢失已中止操作。`);
  }

  const raw = await readFile(filePath, "utf8");
  return {
    exists: true,
    text: stripBom ? stripUtf8Bom(raw) : raw,
    size: stat.size,
  };
}

/**
 * readTextIfExists returns UTF-8 file contents (with UTF-8 BOM stripped) or
 * `null` ONLY when the file does not exist (`ENOENT`). Oversized files or
 * non-regular files throw so callers cannot silently wipe user files.
 */
export async function readTextIfExists(filePath, maxBytes = DEFAULT_CONFIG_MAX_BYTES) {
  const res = await readExistingTextStrict(filePath, { maxBytes, stripBom: true });
  return res.exists ? res.text : null;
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

function normalizePathForCompare(targetPath) {
  const resolved = resolve(String(targetPath || ""));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * createBackupSnapshot saves the before-state of each target file (whether it
 * existed and its raw bytes copied into `backupRoot/<client>/<stamp>/`) so a
 * subsequent restore can either put back the exact original file or remove a
 * newly created file cleanly.
 */
export async function createBackupSnapshot(
  backupRoot,
  clientId,
  targetFiles,
  extraMeta = {},
  { publishLatest = true } = {},
) {
  const stamp = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`;
  const snapshotDir = join(backupRoot, clientId, stamp);
  await mkdir(snapshotDir, { recursive: true, mode: 0o700 });

  const entries = [];
  for (const [index, targetPath] of targetFiles.entries()) {
    const existed = await fileExists(targetPath);
    const slotName = `file-${index}.bak`;
    let beforeSha256 = null;
    if (existed) {
      const targetStat = await lstat(targetPath);
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
        throw new Error(`目标路径 ${targetPath} 不是普通文件，无法安全备份。`);
      }
      const bytes = await readFile(targetPath);
      beforeSha256 = sha256Hex(bytes);
      await writeAtomicFile(join(snapshotDir, slotName), bytes);
    }
    entries.push({
      targetPath,
      existed,
      backupFile: existed ? slotName : null,
      beforeSha256,
      afterSha256: null,
    });
  }

  const manifest = {
    version: 2,
    clientId,
    createdAt: new Date().toISOString(),
    snapshotDir,
    entries,
    extraMeta,
  };
  await writeAtomicFile(join(snapshotDir, "manifest.json"), JSON.stringify(manifest, null, 2));
  if (publishLatest) {
    await writeAtomicFile(join(backupRoot, clientId, "latest.json"), JSON.stringify(manifest, null, 2));
  }
  return manifest;
}

/**
 * finalizeBackupSnapshot records the post-import SHA-256 digests of each
 * tracked file so later restore logic can detect user edits made after import.
 */
export async function finalizeBackupSnapshot(backupRoot, clientId, manifest) {
  if (!manifest || !Array.isArray(manifest.entries) || !manifest.snapshotDir) return manifest;
  const updatedEntries = [];
  for (const entry of manifest.entries) {
    let afterSha256 = null;
    try {
      const stat = await lstat(entry.targetPath);
      if (stat.isFile()) {
        afterSha256 = sha256Hex(await readFile(entry.targetPath));
      }
    } catch {
      afterSha256 = null;
    }
    updatedEntries.push({ ...entry, afterSha256 });
  }
  const updated = { ...manifest, entries: updatedEntries };
  await writeAtomicFile(join(manifest.snapshotDir, "manifest.json"), JSON.stringify(updated, null, 2));
  await writeAtomicFile(join(backupRoot, clientId, "latest.json"), JSON.stringify(updated, null, 2));
  return updated;
}

/**
 * createSafetySnapshot archives the current on-disk files into
 * `<backupRoot>/<clientId>-pre-restore/<stamp>/` without touching `latest.json`
 * so post-import user edits are never irretrievably lost during a restore.
 */
export async function createSafetySnapshot(backupRoot, clientId, targetFiles, extraMeta = {}) {
  if (!backupRoot) return null;
  const stamp = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`;
  const snapshotDir = join(backupRoot, `${clientId}-pre-restore`, stamp);
  const existingTargets = [];
  for (const targetPath of targetFiles) {
    try {
      const stat = await lstat(targetPath);
      if (stat.isFile()) existingTargets.push(targetPath);
    } catch {
      // Skip missing files.
    }
  }
  if (existingTargets.length === 0) return null;

  await mkdir(snapshotDir, { recursive: true, mode: 0o700 });
  const entries = [];
  for (const [index, targetPath] of existingTargets.entries()) {
    const slotName = `file-${index}.bak`;
    await copyFile(targetPath, join(snapshotDir, slotName));
    entries.push({ targetPath, backupFile: slotName });
  }
  const manifest = {
    version: 1,
    clientId,
    kind: "pre-restore-safety",
    createdAt: new Date().toISOString(),
    snapshotDir,
    entries,
    extraMeta,
  };
  await writeAtomicFile(join(snapshotDir, "manifest.json"), JSON.stringify(manifest, null, 2));
  return manifest;
}

/**
 * loadLatestBackupManifest reads `<backupRoot>/<clientId>/latest.json`, or returns null.
 */
export async function loadLatestBackupManifest(backupRoot, clientId) {
  let raw = null;
  try {
    raw = await readTextIfExists(join(backupRoot, clientId, "latest.json"), 1024 * 1024);
  } catch {
    return null;
  }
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
 *
 * Guarantees:
 * - Validates every target path against `allowedTargetPaths` when supplied.
 * - Verifies every deletion (only ignoring ENOENT; surfacing EBUSY/EPERM).
 * - Keeps the backup snapshot and `latest.json` intact if any file restore fails
 *   so the user can close locking apps and retry safely.
 */
export async function restoreLatestBackup(backupRoot, clientId, { allowedTargetPaths = null } = {}) {
  const manifest = await loadLatestBackupManifest(backupRoot, clientId);
  if (!manifest) {
    throw new Error("未找到可还原的备份记录。");
  }

  const allowedSet = Array.isArray(allowedTargetPaths)
    ? new Set(allowedTargetPaths.map((p) => normalizePathForCompare(p)))
    : null;

  const clientRootNorm = normalizePathForCompare(join(backupRoot, clientId));
  const snapshotDirNorm = normalizePathForCompare(manifest.snapshotDir);
  if (dirname(snapshotDirNorm) !== clientRootNorm) {
    throw new Error("备份快照目录校验失败，已中止还原。");
  }
  if (manifest.clientId && manifest.clientId !== clientId) {
    throw new Error("备份清单所属客户端不匹配，已中止还原。");
  }

  // Phase 1: Validate all entries, pre-read & hash-verify backup payloads, and journal current targets before mutating disk.
  const plan = [];
  for (const entry of manifest.entries) {
    if (!entry || typeof entry.targetPath !== "string" || !entry.targetPath.trim()) {
      throw new Error("备份清单包含无效条目，已中止还原。");
    }
    if (allowedSet && !allowedSet.has(normalizePathForCompare(entry.targetPath))) {
      throw new Error(`备份清单包含非受控目标路径（${entry.targetPath}），已中止还原。`);
    }
    if (entry.existed) {
      if (typeof entry.backupFile !== "string" || entry.backupFile.includes("..") || entry.backupFile.includes("/") || entry.backupFile.includes("\\")) {
        throw new Error("备份清单文件索引无效，已中止还原。");
      }
      const sourcePath = join(manifest.snapshotDir, entry.backupFile);
      const srcStat = await lstat(sourcePath);
      if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
        throw new Error("备份文件不是普通文件，已中止还原。");
      }
      const bytes = await readFile(sourcePath);
      const expectedSha = typeof entry.beforeSha256 === "string" && entry.beforeSha256 ? entry.beforeSha256 : null;
      if (expectedSha && sha256Hex(bytes) !== expectedSha) {
        throw new Error(`备份文件已损坏（SHA-256 校验未通过）：${entry.backupFile}`);
      }
      plan.push({ targetPath: entry.targetPath, existed: true, bytes, expectedSha: expectedSha || sha256Hex(bytes) });
    } else {
      plan.push({ targetPath: entry.targetPath, existed: false, bytes: null, expectedSha: null });
    }
  }
  if (plan.length === 0) {
    throw new Error("备份清单为空，已中止还原。");
  }

  // Snapshot current on-disk state of every target so a mid-restore failure rolls back cleanly.
  const journal = [];
  for (const item of plan) {
    let hadCurrent = false;
    let currentBytes = null;
    try {
      const curStat = await lstat(item.targetPath);
      if (curStat.isFile()) {
        hadCurrent = true;
        currentBytes = await readFile(item.targetPath);
      }
    } catch (err) {
      if (!err || err.code !== "ENOENT") {
        throw new Error(`无法读取当前配置文件 ${item.targetPath}，已中止还原。`);
      }
    }
    journal.push({ targetPath: item.targetPath, hadCurrent, currentBytes });
  }

  // Phase 2: Apply writes & deletions, rolling back all mutated files on any failure.
  const mutated = [];
  try {
    for (let i = 0; i < plan.length; i += 1) {
      const item = plan[i];
      const prev = journal[i];
      if (item.existed) {
        await writeAtomicFile(item.targetPath, item.bytes);
        mutated.push(prev);
        const writtenBytes = await readFile(item.targetPath);
        if (sha256Hex(writtenBytes) !== item.expectedSha) {
          throw new Error(`还原文件后校验失败：${item.targetPath}`);
        }
      } else {
        try {
          await rm(item.targetPath, { force: false });
          if (prev.hadCurrent) mutated.push(prev);
        } catch (err) {
          if (!err || err.code !== "ENOENT") {
            throw new Error(
              `无法删除导入时生成的文件（可能被客户端占用，请先退出对应客户端后重试）：${item.targetPath} (${err instanceof Error ? err.message : String(err)})`,
            );
          }
        }
        if (await fileExists(item.targetPath)) {
          throw new Error(`文件仍存在且未能移除，请关闭相关程序后重试：${item.targetPath}`);
        }
      }
    }
  } catch (applyErr) {
    for (const prev of mutated.reverse()) {
      try {
        if (prev.hadCurrent && prev.currentBytes !== null) {
          await writeAtomicFile(prev.targetPath, prev.currentBytes);
        } else {
          await rm(prev.targetPath, { force: true });
        }
      } catch {}
    }
    throw applyErr;
  }

  // Phase 3: Only after every target file matches the snapshot, consume this snapshot and promote the next oldest.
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
      const candidateRaw = await readTextIfExists(join(clientDir, folder, "manifest.json"), 1024 * 1024).catch(() => null);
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
