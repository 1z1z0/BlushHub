import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  appendBatch, crc32c, maskedCRC, PREFIX, readDatabase, records, tableEntries, unsnappy,
} from "../desktop/codex-leveldb.mjs";
import {
  applyCodexI18nFix,
  diagnoseCodexI18n,
  findCodexLevelDB,
  formatCrossDriveError,
  inspectCodexStorage,
  mergeEvaluation,
  restoreCodexI18nBackup,
  statsigHash,
} from "../desktop/codex-i18n-fix.mjs";

const windows = { skip: process.platform !== "win32" };
const run = promisify(execFile);
const cache = "statsig.cached.evaluations.4271856326";
const config = "4269166702";
const fixture = JSON.stringify({
  source: "Network", receivedAt: 10, stableID: null, fullUserHash: "retain",
  data: JSON.stringify({
    feature_gates: { other: { value: true } }, time: 7, has_updates: true,
    dynamic_configs: { [config]: { value: { enable_i18n: false } } },
    layer_configs: { [config]: { value: { enable_i18n: false, locale_source: "SYSTEM" } }, other: { value: {} } },
  }),
});

function fullRecord(data) {
  const buf = Buffer.alloc(7 + data.length);
  buf[6] = 1;
  buf.writeUInt16LE(data.length, 4);
  data.copy(buf, 7);
  buf.writeUInt32LE(maskedCRC(buf.subarray(6)));
  return buf;
}

async function sample(t, raw = fixture) {
  const root = resolve("dist");
  await mkdir(root, { recursive: true });
  const temp = await mkdtemp(join(root, "i18n-test-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const dir = join(temp, "leveldb");
  await mkdir(dir);
  await writeFile(join(dir, "LOCK"), "");
  await writeFile(join(dir, "CURRENT"), "MANIFEST-000001\n");
  await writeFile(join(dir, "MANIFEST-000001"), fullRecord(Buffer.from([2, 2, 3, 3, 4, 5])));
  const puts = raw === null
    ? [["statsig.stable_id.685440364", '"fixture"']]
    : [[cache, raw]];
  const bytes = appendBatch(Buffer.alloc(0), 8n, puts.map(([key, text]) =>
    [Buffer.from(PREFIX + key), Buffer.from("\x01" + text)]));
  await writeFile(join(dir, "000002.log"), bytes);
  return dir;
}

test("MSIX web profile takes precedence over Win32 and accepts an exact override", async t => {
  const dir = await sample(t);
  const env = { LOCALAPPDATA: dir, APPDATA: dir };
  const win32 = join(dir, "Codex/Local Storage/leveldb");
  const msix = join(dir, "Packages/OpenAI.Codex_test/LocalCache/Roaming/Codex/web/Codex/Default/Local Storage/leveldb");
  for (const path of [win32, msix]) {
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "CURRENT"), "");
    assert.equal(await findCodexLevelDB({ env }), path);
  }
  assert.equal(await findCodexLevelDB({ env, dir }), dir);
});

test("CRC32C vector, block trailers, fragmented WriteBatch and corruption rejection", async t => {
  assert.equal(crc32c(Buffer.from("123456789")), 0xe3069283);
  const dir = await sample(t);
  const db = await readDatabase(dir);
  assert.equal(db.sequence, 8n);
  for (const leftover of [0, 3, 7, 8]) {
    const log = fullRecord(Buffer.alloc(32768 - leftover - 7));
    const updated = appendBatch(log, 9n, [[Buffer.from("k"), Buffer.alloc(100000, 34)]]);
    const [, batch] = [...records(updated)];
    assert.equal(batch.take(8).readBigUInt64LE(), 9n);
    assert.equal(batch.take(4).readUInt32LE(), 1);
    assert.equal(batch.byte(), 1);
    assert.equal(batch.slice().toString(), "k");
    assert.equal(batch.slice().length, 100000);
    updated[updated.length - 1] ^= 1;
    assert.throws(() => [...records(updated)], /校验失败/);
  }
});

function table(compressed) {
  function makeBlock(key, data, compress) {
    const block = Buffer.concat([Buffer.from([0, key.length, data.length]), key, data,
      Buffer.from([0, 0, 0, 0, 1, 0, 0, 0])]);
    const bytes = compress ? Buffer.concat([Buffer.from([block.length, (block.length - 1) << 2]), block]) : block;
    const content = Buffer.concat([bytes, Buffer.from([Number(compress)])]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32LE(maskedCRC(content));
    return Buffer.concat([content, crc]);
  }
  const internal = Buffer.from([97, 1, 11, 0, 0, 0, 0, 0, 0]);
  const data = makeBlock(internal, Buffer.from("test"), compressed);
  const index = makeBlock(internal, Buffer.from([0, data.length - 5]), false);
  const footer = Buffer.alloc(48);
  footer.set([0, 0, data.length, index.length - 5]);
  footer.writeBigUInt64LE(0xdb4775248b80fb57n, 40);
  return Buffer.concat([data, index, footer]);
}

test("SSTable uncompressed and Snappy data, copy overlap, invalid CRC and offsets", () => {
  for (const compressed of [true, false]) {
    const file = table(compressed);
    assert.deepEqual([...tableEntries(file)], [[Buffer.from("a"), Buffer.from("test"), 11n, 1]]);
    file[4] ^= 1;
    assert.throws(() => [...tableEntries(file)]);
  }
  assert.equal(unsnappy(Buffer.from([8, 4, 97, 98, 22, 2, 0])).toString(), "abababab");
  assert.throws(() => unsnappy(Buffer.from([3, 10, 0, 0])));
});

test("SDK v1 preserves unrelated fields, v2 clones shared references, invalid JSON refused", () => {
  assert.equal(statsigHash("72216192"), config);
  const wrapper = JSON.parse(mergeEvaluation(fixture, 42));
  const before = JSON.parse(JSON.parse(fixture).data);
  before.layer_configs[config].value.enable_i18n = true;
  assert.deepEqual(JSON.parse(wrapper.data), before);
  assert.equal(wrapper.fullUserHash, "retain");
  assert.equal(wrapper.receivedAt, 42);
  const v2 = { response_format: "init-v2", values: [{ enable_i18n: false }],
    layer_configs: { 72216192: { v: 0 }, other: { v: 0 } } };
  const after = JSON.parse(JSON.parse(mergeEvaluation(JSON.stringify({ data: JSON.stringify(v2) }), 42)).data);
  assert.equal(after.values[after.layer_configs.other.v].enable_i18n, false);
  assert.equal(after.values[after.layer_configs["72216192"].v].enable_i18n, true);
  assert.throws(() => mergeEvaluation("{", 42));
});

test("verified snapshot, idempotent fix, exact restore and damaged backup refusal", windows, async t => {
  const dir = await sample(t);
  const file = join(dir, "000002.log");
  const before = await readFile(file);
  const fixed = await applyCodexI18nFix({ dir });
  assert.equal(fixed.ok, true, fixed.error);
  assert.equal(fixed.cache.enabled, 1);
  assert.deepEqual(await readFile(join(fixed.backup.path, "000002.log")), before);
  assert.equal((await applyCodexI18nFix({ dir })).unchanged, true);
  await writeFile(join(dir, "LOG.old"), "new");
  assert.equal((await restoreCodexI18nBackup({ dir })).ok, true);
  assert.deepEqual(await readFile(file), before);
  assert.deepEqual(await readdir(dir), await readdir(fixed.backup.path));
  await writeFile(join(fixed.backup.path, "000002.log"), "");
  assert.equal((await restoreCodexI18nBackup({ dir })).code, "BACKUP");
  assert.deepEqual(await readFile(file), before);
});

test("active Windows LOCK refuses both operations, without changing the WAL", windows, async t => {
  const dir = await sample(t);
  const file = join(dir, "000002.log");
  const before = await readFile(file);
  const holder = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$h=[IO.File]::Open($env:TEST_LOCK,'Open','ReadWrite','None'); [Console]::WriteLine('ready'); [void][Console]::ReadLine(); $h.Dispose()"],
    { windowsHide: true, env: { ...process.env, TEST_LOCK: join(dir, "LOCK") } });
  const finished = once(holder, "close");
  try {
    await once(holder.stdout, "data");
    for (const fn of [applyCodexI18nFix, restoreCodexI18nBackup]) {
      assert.equal((await fn({ dir })).code, "BUSY");
    }
    assert.deepEqual(await readFile(file), before);
  } finally { holder.stdin.end("\n"); await finished; }
});

test("missing LOCK blocks writes and bounded retry tolerates delayed creation and release", windows, async t => {
  const dir = await sample(t);
  const lock = join(dir, "LOCK");
  const file = join(dir, "000002.log");
  const before = await readFile(file);
  await rm(lock);
  assert.equal((await applyCodexI18nFix({ dir, retryBusyMs: 60 })).code, "LOCK");
  assert.deepEqual(await readFile(file), before);
  const pending = applyCodexI18nFix({ dir, retryBusyMs: 3500 });
  await new Promise(resolve => setTimeout(resolve, 150));
  await writeFile(lock, "");
  const fixed = await pending;
  assert.equal(fixed.ok, true, fixed.error);
  const holder = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$h=[IO.File]::Open($env:TEST_LOCK,'Open','ReadWrite','None'); [Console]::WriteLine('ready'); Start-Sleep -Milliseconds 1000; $h.Dispose()"],
    { windowsHide: true, env: { ...process.env, TEST_LOCK: lock } });
  const finished = once(holder, "close");
  await once(holder.stdout, "data");
  const restored = await restoreCodexI18nBackup({ dir, retryBusyMs: 3500 });
  await finished;
  assert.equal(restored.ok, true, restored.error);
  assert.deepEqual(await readFile(file), before);
});

test("CLI check, offline fix from stable ID, restore and invalid args", windows, async t => {
  const dir = await sample(t, null);
  const cli = (...args) => run(process.execPath, ["tools/codex-i18n-fixer/cli.mjs", "--dir", dir, "--json", ...args])
    .then(({ stdout }) => JSON.parse(stdout));
  assert.equal((await cli("--check")).cache.total, 0);
  const fixed = await cli("--fix");
  assert.equal(fixed.cache.enabled, 2);
  assert.equal(JSON.stringify(fixed).includes("fixture"), false);
  const { entries } = await readDatabase(dir);
  for (const key of fixed.cache.keys) {
    const wrapper = JSON.parse(entries.get(key));
    assert.equal(wrapper.stableID, "fixture");
    const body = JSON.parse(wrapper.data);
    assert.equal(body.response_format, "init-v2");
    assert.equal(body.has_updates, true);
    assert.deepEqual(body.values[body.layer_configs["72216192"].v], { locale_source: "IDE", enable_i18n: true });
    assert.deepEqual(body.dynamic_configs, {});
  }
  assert.equal((await cli("--restore")).ok, true);
  assert.equal((await readDatabase(dir)).entries.size, 1);
  await assert.rejects(cli("--fix", "--restore"), { code: 2 });
});

test("inspectCodexStorage detects WpSystem junctions, non-system Appx volumes, and avoids false positives", async t => {
  const root = resolve("dist");
  await mkdir(root, { recursive: true });
  const temp = await mkdtemp(join(root, "i18n-storage-"));
  t.after(() => rm(temp, { recursive: true, force: true }));

  const localAppData = join(temp, "LocalAppData");
  const pkgDir = join(localAppData, "Packages", "OpenAI.Codex_test");
  await mkdir(pkgDir, { recursive: true });
  const wpTarget = join(temp, "WpSystem", "S-1-5-21-1000", "AppData", "Local", "Packages", "OpenAI.Codex_test", "LocalCache");
  await mkdir(wpTarget, { recursive: true });
  const localCache = join(pkgDir, "LocalCache");
  await symlink(wpTarget, localCache, process.platform === "win32" ? "junction" : "dir");

  const env = { SystemDrive: "C:", LOCALAPPDATA: localAppData, APPDATA: join(temp, "Roaming") };

  // 1. Real NTFS junction into WpSystem (even when package volume reports C: or is unknown)
  const wpRes = await inspectCodexStorage({
    env,
    appxStorage: {
      packageFullName: "OpenAI.Codex_26.1218.6710.0_x64__test",
      packageFamilyName: "OpenAI.Codex_test",
      packageVolume: "C:\\Program Files\\WindowsApps",
      packageOnSystemVolume: true,
      defaultVolume: "D:\\WindowsApps",
      defaultVolumeIsSystem: false,
      systemVolume: "C:\\Program Files\\WindowsApps",
    },
  });
  assert.equal(wpRes.crossDrive, true);
  assert.equal(wpRes.isWpSystem, true);
  assert.equal(wpRes.reason, "wp_system_junction");
  assert.equal(wpRes.canMovePackage, false);
  assert.match(formatCrossDriveError(wpRes), /WpSystem/);
  assert.match(formatCrossDriveError(wpRes), /保存新内容的地方/);

  // 2. Non-system Appx volume (D:\WindowsApps) with D:\WpSystem junction offers one-click move
  const movable = await inspectCodexStorage({
    env: { SystemDrive: "C:", LOCALAPPDATA: localAppData },
    lstatFn: async () => ({ isSymbolicLink: () => true }),
    readlinkFn: async () => "\\??\\D:\\WpSystem\\S-1-5-21-1000\\AppData\\Local\\Packages\\OpenAI.Codex_test\\LocalCache",
    appxStorage: {
      packageFullName: "OpenAI.Codex_26.1218.6710.0_x64__test",
      packageFamilyName: "OpenAI.Codex_test",
      packageVolume: "D:\\WindowsApps",
      packageOnSystemVolume: false,
      defaultVolume: "D:\\WindowsApps",
      defaultVolumeIsSystem: false,
      systemVolume: "C:\\Program Files\\WindowsApps",
    },
  });
  assert.equal(movable.crossDrive, true);
  assert.equal(movable.isWpSystem, true);
  assert.equal(movable.actualDrive, "D:");
  assert.equal(movable.canMovePackage, true);
  assert.match(formatCrossDriveError(movable), /D:\\WpSystem/);
  assert.match(formatCrossDriveError(movable), /迁移 Codex 到 C: 盘/);

  // 3. Healthy C: install even when Windows default Appx volume is D:\WindowsApps must NOT false-positive
  const healthy = await inspectCodexStorage({
    env: { SystemDrive: "C:", LOCALAPPDATA: localAppData },
    lstatFn: async () => ({ isSymbolicLink: () => false }),
    realpathFn: async () => "C:\\Users\\Alice\\AppData\\Local\\Packages\\OpenAI.Codex_test\\LocalCache",
    appxStorage: {
      packageFullName: "OpenAI.Codex_26.1218.6710.0_x64__test",
      packageFamilyName: "OpenAI.Codex_test",
      packageVolume: "C:\\Program Files\\WindowsApps",
      packageOnSystemVolume: true,
      defaultVolume: "D:\\WindowsApps",
      defaultVolumeIsSystem: false,
      systemVolume: "C:\\Program Files\\WindowsApps",
    },
  });
  assert.equal(healthy.crossDrive, false);
  assert.equal(healthy.defaultVolumeIsSystem, false);
  assert.equal(healthy.canMovePackage, false);

  // 4. Custom --dir override must not be flagged as MSIX cross-drive
  const custom = await inspectCodexStorage({
    dir: "F:\\backup\\leveldb",
    env,
    customDir: true,
  });
  assert.equal(custom.crossDrive, false);
});

test("diagnoseCodexI18n and applyCodexI18nFix report CROSS_DRIVE instead of NOT_FOUND for WpSystem Codex", windows, async t => {
  const root = resolve("dist");
  await mkdir(root, { recursive: true });
  const temp = await mkdtemp(join(root, "i18n-crossdrive-"));
  t.after(() => rm(temp, { recursive: true, force: true }));

  const localAppData = join(temp, "LocalAppData");
  const pkgDir = join(localAppData, "Packages", "OpenAI.Codex_test");
  await mkdir(pkgDir, { recursive: true });
  const wpTarget = join(temp, "WpSystem", "S-1-5-21-1000", "AppData", "Local", "Packages", "OpenAI.Codex_test", "LocalCache");
  await mkdir(wpTarget, { recursive: true });
  await symlink(wpTarget, join(pkgDir, "LocalCache"), "junction");

  const env = { ...process.env, SystemDrive: "C:", LOCALAPPDATA: localAppData, APPDATA: join(temp, "Roaming") };
  const diag = await diagnoseCodexI18n({ env });
  assert.equal(diag.ok, false);
  assert.equal(diag.code, "CROSS_DRIVE");
  assert.equal(diag.storage?.crossDrive, true);
  assert.equal(diag.storage?.isWpSystem, true);
  assert.match(diag.error, /EXDEV/);

  const applied = await applyCodexI18nFix({ env });
  assert.equal(applied.ok, false);
  assert.equal(applied.code, "CROSS_DRIVE");
  assert.equal(applied.storage?.crossDrive, true);
});
