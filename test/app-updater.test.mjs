import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  compareSemver,
  createAppUpdater,
  parseElectronMajor,
  parseSemverParts,
  selectBestAsarAsset,
  selectBestWindowsAsset,
  verifyAsarHeader,
} from "../desktop/app-updater.mjs";

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function buildValidAsarBuffer(headerObj = {
  files: {
    "package.json": { size: 2, offset: "0" },
    desktop: { files: { "main.mjs": { size: 4, offset: "2" } } },
  },
}) {
  const jsonBuf = Buffer.from(JSON.stringify(headerObj), "utf8");
  const alignedJsonLen = Math.ceil(jsonBuf.byteLength / 4) * 4;
  const headerPayloadSize = 4 + alignedJsonLen;
  const headerSize = 4 + headerPayloadSize;
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(headerSize, 4);
  prefix.writeUInt32LE(headerPayloadSize, 8);
  prefix.writeUInt32LE(jsonBuf.byteLength, 12);
  const pad = Buffer.alloc(alignedJsonLen - jsonBuf.byteLength);
  const body = Buffer.from("{}code", "utf8");
  return Buffer.concat([prefix, jsonBuf, pad, body]);
}

test("compareSemver and selectBestWindowsAsset prioritize NSIS Setup.exe with GitHub digest", () => {
  assert.deepEqual(parseSemverParts("v0.2.0")?.normalized, "0.2.0");
  assert.equal(compareSemver("0.2.0", "0.1.0"), 1);
  assert.equal(compareSemver("v0.2.0", "0.2.0"), 0);
  assert.equal(compareSemver("0.2.0-beta.1", "0.2.0"), -1);

  const chosen = selectBestWindowsAsset([
    {
      name: "BlushHub-Portable-0.2.0.exe",
      browser_download_url: "https://github.com/1z1z0/BlushHub/releases/download/v0.2.0/BlushHub-Portable-0.2.0.exe",
      size: 85_000_000,
    },
    {
      name: "BlushHub-Setup-0.2.0.exe",
      browser_download_url: "https://github.com/1z1z0/BlushHub/releases/download/v0.2.0/BlushHub-Setup-0.2.0.exe",
      size: 90_000_000,
      digest: `sha256:${"a".repeat(64)}`,
    },
  ]);
  assert.ok(chosen);
  assert.equal(chosen.name, "BlushHub-Setup-0.2.0.exe");
  assert.equal(chosen.installerKind, "nsis");
  assert.equal(chosen.sha256, "a".repeat(64));
});

test("createAppUpdater checks GitHub Releases, verifies SHA-256, and triggers silent NSIS self-upgrade", async () => {
  const installerBytes = Buffer.from("simulated-nsis-setup-binary-v0.3.0");
  const validSha = sha256Hex(installerBytes);

  let spawnedInstall = null;
  let quitCalled = false;

  const updater = createAppUpdater({
    currentVersion: "0.2.0",
    githubRepo: "1z1z0/BlushHub",
    fetcher: async (url) => {
      const str = String(url);
      if (str === "https://api.github.com/repos/1z1z0/BlushHub/releases/latest") {
        return new Response(
          JSON.stringify({
            tag_name: "v0.3.0",
            html_url: "https://github.com/1z1z0/BlushHub/releases/tag/v0.3.0",
            body: "- 新增安装向导与一键更新",
            assets: [
              {
                name: "BlushHub-Setup-0.3.0.exe",
                browser_download_url: "https://github.com/1z1z0/BlushHub/releases/download/v0.3.0/BlushHub-Setup-0.3.0.exe",
                size: installerBytes.byteLength,
                digest: `sha256:${validSha}`,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (str.endsWith("/BlushHub-Setup-0.3.0.exe")) {
        return new Response(installerBytes, {
          status: 200,
          headers: { "Content-Length": String(installerBytes.byteLength) },
        });
      }
      return new Response("not found", { status: 404 });
    },
    quitAndInstall: (exePath, args) => {
      spawnedInstall = { exePath, args };
    },
    onAppQuit: () => {
      quitCalled = true;
    },
  });

  const checkRes = await updater.checkForUpdates();
  assert.equal(checkRes.ok, true);
  assert.equal(checkRes.hasUpdate, true);
  assert.equal(checkRes.status.latestVersion, "0.3.0");

  if (process.platform === "win32") {
    const dlRes = await updater.downloadAndInstall({ interactive: false });
    assert.equal(dlRes.ok, true);
    assert.equal(dlRes.installing, true);
    assert.ok(spawnedInstall);
    assert.deepEqual(spawnedInstall.args, ["/S", "--updated", "--force-run"]);
    await new Promise((r) => setTimeout(r, 320));
    assert.equal(quitCalled, true);
  }
});

test("createAppUpdater rejects tampered update binary on SHA-256 mismatch and supports mirror fallback", async () => {
  const tamperedUpdater = createAppUpdater({
    currentVersion: "0.2.0",
    getGatewayOrigin: () => "https://blushapi.com",
    fetcher: async (url) => {
      const str = String(url);
      if (str.startsWith("https://api.github.com/")) {
        return new Response("private repo 404", { status: 404 });
      }
      if (str === "https://blushapi.com/blushhub-update.json") {
        return new Response(
          JSON.stringify({
            version: "0.2.1",
            url: "https://mirror.blushapi.com/BlushHub-Setup-0.2.1.exe",
            sha256: "b".repeat(64),
          }),
          { status: 200 },
        );
      }
      if (str === "https://mirror.blushapi.com/BlushHub-Setup-0.2.1.exe") {
        return new Response(Buffer.from("wrong-bytes"), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const checked = await tamperedUpdater.checkForUpdates();
  assert.equal(checked.ok, true);
  assert.equal(checked.hasUpdate, true);
  assert.equal(checked.status.latestVersion, "0.2.1");

  if (process.platform === "win32") {
    const failedDl = await tamperedUpdater.downloadAndInstall();
    assert.equal(failedDl.ok, false);
    assert.match(failedDl.error || "", /SHA-256/);
  }
});

test("createAppUpdater rejects missing SHA-256, size mismatch, and spawn errors without quitting BlushHub", async () => {
  // 1. Missing SHA-256 must refuse auto-install
  const noShaUpdater = createAppUpdater({
    currentVersion: "0.2.0",
    fetcher: async (url) => {
      if (String(url).includes("/releases/latest")) {
        return new Response(
          JSON.stringify({
            tag_name: "v0.3.0",
            assets: [
              {
                name: "BlushHub-Setup-0.3.0.exe",
                browser_download_url: "https://github.com/1z1z0/BlushHub/releases/download/v0.3.0/BlushHub-Setup-0.3.0.exe",
                size: 100,
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    },
  });
  await noShaUpdater.checkForUpdates();
  if (process.platform === "win32") {
    const res = await noShaUpdater.downloadAndInstall();
    assert.equal(res.ok, false);
    assert.match(res.error || "", /SHA-256/);
  }

  // 2. Spawn failure must NOT call onAppQuit and must report error
  const payload = Buffer.from("valid-installer-bytes-v0.4.0");
  const validSha = sha256Hex(payload);
  let quitCalled = false;
  const spawnFailUpdater = createAppUpdater({
    currentVersion: "0.2.0",
    fetcher: async (url) => {
      if (String(url).includes("/releases/latest")) {
        return new Response(
          JSON.stringify({
            tag_name: "v0.4.0",
            assets: [
              {
                name: "BlushHub-Setup-0.4.0.exe",
                browser_download_url: "https://github.com/1z1z0/BlushHub/releases/download/v0.4.0/BlushHub-Setup-0.4.0.exe",
                size: payload.byteLength,
                digest: `sha256:${validSha}`,
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(payload, { status: 200, headers: { "Content-Length": String(payload.byteLength) } });
    },
    quitAndInstall: async () => {
      throw new Error("EACCES: permission denied");
    },
    onAppQuit: () => {
      quitCalled = true;
    },
  });
  await spawnFailUpdater.checkForUpdates();
  if (process.platform === "win32") {
    const res = await spawnFailUpdater.downloadAndInstall();
    assert.equal(res.ok, false);
    assert.match(res.error || "", /EACCES/);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(quitCalled, false);
  }

  // 3. SemVer 2.0 numeric prerelease ordering
  assert.equal(compareSemver("0.2.0-beta.10", "0.2.0-beta.2"), 1);
});

test("Windows installer retries access denial, verifies again and only quits on successful launch", {
  skip: process.platform !== "win32",
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "blushhub-launch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bytes = Buffer.from("verified setup");
  const run = async (scenario) => {
    const launches = [];
    let opened = 0;
    let quits = 0;
    const updater = createAppUpdater({
      currentVersion: "0.2.5",
      installerDirectory: dir,
      fetcher: async (url) => {
        if (url === "https://blushapi.com/blushhub-update.json") {
          return Response.json({
            version: "v0.2.6",
            setup_url: "/downloads/BlushHub-Setup-0.2.6.exe",
            setup_size_bytes: bytes.length,
            setup_sha256: sha256Hex(bytes),
          });
        }
        if (url.endsWith(".exe")) return new Response(bytes);
        return new Response("missing", { status: 404 });
      },
      quitAndInstall: async (path, args) => {
        launches.push({ path, args });
        if (scenario === "transient" && launches.length === 2) return;
        if (scenario === "tamper") await writeFile(path, Buffer.alloc(bytes.length));
        throw Object.assign(new Error("spawn EACCES"), { code: "EACCES" });
      },
      openInstaller: async (path) => {
        opened++;
        assert.equal(path, launches[0].path);
        assert.deepEqual(await readFile(path), bytes);
        return scenario === "blocked" ? "系统拒绝启动" : "";
      },
      onAppQuit: () => { quits++; },
    });
    const result = await updater.downloadAndInstall({ interactive: scenario === "blocked" });
    await new Promise((r) => setTimeout(r, 320));
    assert.equal(launches.length, scenario === "tamper" ? 1 : 2);
    assert.ok(launches[0].path.startsWith(dir));
    for (const launch of launches) {
      assert.equal(launch.path, launches[0].path);
      assert.deepEqual(launch.args, scenario === "blocked" ? [] : ["/S", "--updated", "--force-run"]);
    }
    assert.equal(opened, Number(["shell", "blocked"].includes(scenario)));
    const success = ["shell", "transient"].includes(scenario);
    assert.equal(result.ok, success, result.error);
    assert.equal(quits, Number(success));
    if (scenario === "tamper") assert.match(result.error, /SHA-256/);
    if (scenario === "blocked") assert.match(result.error, /系统拒绝启动/);
  };
  await Promise.all(["transient", "shell", "blocked", "tamper"].map(run));
});

test("createAppUpdater ignores SPA HTML on same-origin mirror and falls back to China-direct jsDelivr blushhub-web.json", async () => {
  const payload = Buffer.from("verified-nsis-setup-v0.2.5-bytes");
  const validSha = sha256Hex(payload);
  const visited = [];
  let spawned = null;

  const updater = createAppUpdater({
    currentVersion: "0.2.4",
    githubRepo: "1z1z0/BlushHub",
    getGatewayOrigin: () => "https://blushapi.com",
    fetcher: async (url) => {
      const str = String(url);
      visited.push(str);
      if (str.startsWith("https://api.github.com/")) {
        throw new Error("ETIMEDOUT");
      }
      if (str === "https://blushapi.com/blushhub-update.json" || str === "https://blushapi.com/downloads/blushhub.json") {
        return new Response("<!doctype html><html><body>SPA</body></html>", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
      if (str === "https://fastly.jsdelivr.net/gh/1z1z0/BlushHub@main/installers/blushhub-web.json") {
        return new Response(
          JSON.stringify({
            version: "v0.2.5",
            updated_at: "2026-12-28",
            setup_url: "https://github.com/1z1z0/BlushHub/releases/download/v0.2.5/BlushHub-Setup-0.2.5.exe",
            setup_mirror_url: "https://cdn.blushapi.com/BlushHub-Setup-0.2.5.exe",
            setup_size_bytes: payload.byteLength,
            setup_sha256: validSha,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (str === "https://cdn.blushapi.com/BlushHub-Setup-0.2.5.exe") {
        return new Response("mirror unavailable", { status: 503 });
      }
      if (str === "https://github.com/1z1z0/BlushHub/releases/download/v0.2.5/BlushHub-Setup-0.2.5.exe") {
        return new Response(payload, {
          status: 200,
          headers: { "Content-Length": String(payload.byteLength) },
        });
      }
      return new Response("not found", { status: 404 });
    },
    quitAndInstall: async (exePath, args) => {
      spawned = { exePath, args };
    },
  });

  const checked = await updater.checkForUpdates();
  assert.equal(checked.ok, true);
  assert.equal(checked.hasUpdate, true);
  assert.equal(checked.status.source, "mirror");
  assert.equal(checked.status.latestVersion, "0.2.5");
  assert.ok(visited.includes("https://blushapi.com/blushhub-update.json"));
  assert.ok(visited.includes("https://blushapi.com/downloads/blushhub.json"));
  assert.ok(visited.includes("https://fastly.jsdelivr.net/gh/1z1z0/BlushHub@main/installers/blushhub-web.json"));

  if (process.platform === "win32") {
    const dl = await updater.downloadAndInstall();
    assert.equal(dl.ok, true);
    assert.ok(spawned);
    assert.deepEqual(spawned.args, ["/S", "--updated", "--force-run"]);
  }
});


test("parallel check merges same-version GitHub and domestic mirror so download always uses blushapi.com first", async () => {
  const installerBytes = Buffer.from("simulated-nsis-setup-v0.2.6-shared-hash");
  const validSha = sha256Hex(installerBytes);
  const downloadedFrom = [];

  const updater = createAppUpdater({
    currentVersion: "0.2.5",
    githubRepo: "1z1z0/BlushHub",
    getGatewayOrigin: () => "https://blushapi.com",
    githubGraceMs: 150,
    mirrorGraceMs: 300,
    fetcher: async (url) => {
      const str = String(url);
      if (str === "https://api.github.com/repos/1z1z0/BlushHub/releases/latest") {
        // GitHub API responds immediately, while GitHub binary download would fail in China.
        return new Response(
          JSON.stringify({
            tag_name: "v0.2.6",
            html_url: "https://github.com/1z1z0/BlushHub/releases/tag/v0.2.6",
            body: "Release notes from GitHub",
            assets: [
              {
                name: "BlushHub-Setup-0.2.6.exe",
                browser_download_url: "https://github.com/1z1z0/BlushHub/releases/download/v0.2.6/BlushHub-Setup-0.2.6.exe",
                size: installerBytes.byteLength,
                digest: `sha256:${validSha}`,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (str === "https://blushapi.com/blushhub-update.json") {
        await new Promise((r) => setTimeout(r, 25));
        return new Response(
          JSON.stringify({
            version: "v0.2.6",
            downloadUrl: "https://blushapi.com/downloads/BlushHub-Setup-0.2.6.exe",
            setup_url: "https://github.com/1z1z0/BlushHub/releases/download/v0.2.6/BlushHub-Setup-0.2.6.exe",
            sizeBytes: installerBytes.byteLength,
            sha256: validSha,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (str === "https://blushapi.com/downloads/BlushHub-Setup-0.2.6.exe") {
        downloadedFrom.push(str);
        return new Response(installerBytes, {
          status: 200,
          headers: { "Content-Length": String(installerBytes.byteLength) },
        });
      }
      if (str.startsWith("https://github.com/1z1z0/BlushHub/releases/download/")) {
        downloadedFrom.push(str);
        return new Response("blocked", { status: 503 });
      }
      return new Response("not found", { status: 404 });
    },
    quitAndInstall: async () => {},
  });

  const checked = await updater.checkForUpdates();
  assert.equal(checked.ok, true);
  assert.equal(checked.hasUpdate, true);
  assert.equal(checked.status.source, "mirror");
  assert.equal(checked.status.latestVersion, "0.2.6");

  if (process.platform === "win32") {
    const dl = await updater.downloadAndInstall();
    assert.equal(dl.ok, true);
    assert.deepEqual(downloadedFrom, ["https://blushapi.com/downloads/BlushHub-Setup-0.2.6.exe"]);
  }
});

test("mirror-first check returns quickly without waiting for hanging GitHub API and resolves relative same-origin URLs", async () => {
  const installerBytes = Buffer.from("relative-url-blushhub-setup-v0.2.6");
  const validSha = sha256Hex(installerBytes);
  let githubAborted = false;
  const downloadedFrom = [];

  const updater = createAppUpdater({
    currentVersion: "0.2.5",
    getGatewayOrigin: () => "https://blushapi.com",
    githubGraceMs: 80,
    fetcher: async (url, init) => {
      const str = String(url);
      if (str.startsWith("https://api.github.com/")) {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            githubAborted = true;
            reject(new Error("aborted"));
          });
        });
      }
      if (str === "https://blushapi.com/blushhub-update.json") {
        return new Response("not found", { status: 404 });
      }
      if (str === "https://blushapi.com/downloads/blushhub.json") {
        return new Response(
          JSON.stringify({
            version: "v0.2.6",
            setup_url: "/downloads/BlushHub-Setup-0.2.6.exe",
            setup_size_bytes: installerBytes.byteLength,
            setup_sha256: validSha,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (str === "https://blushapi.com/downloads/BlushHub-Setup-0.2.6.exe") {
        downloadedFrom.push(str);
        return new Response(installerBytes, {
          status: 200,
          headers: { "Content-Length": String(installerBytes.byteLength) },
        });
      }
      return new Response("not found", { status: 404 });
    },
    quitAndInstall: async () => {},
  });

  const startedAt = Date.now();
  const checked = await updater.checkForUpdates();
  const elapsedMs = Date.now() - startedAt;

  assert.equal(checked.ok, true);
  assert.equal(checked.hasUpdate, true);
  assert.equal(checked.status.latestVersion, "0.2.6");
  assert.equal(checked.status.source, "mirror");
  assert.equal(githubAborted, true);
  assert.ok(elapsedMs < 1500, `Expected fast return within grace window, took ${elapsedMs}ms`);

  if (process.platform === "win32") {
    const dl = await updater.downloadAndInstall();
    assert.equal(dl.ok, true);
    assert.deepEqual(downloadedFrom, ["https://blushapi.com/downloads/BlushHub-Setup-0.2.6.exe"]);
  }
});

test("app.asar incremental hot-update validates header & SHA-256, applies atomically, and falls back to NSIS when incompatible or unavailable", async () => {
  assert.equal(parseElectronMajor("35.2.0"), 35);
  assert.equal(parseElectronMajor("v35"), 35);
  assert.equal(parseElectronMajor("invalid"), null);

  const validAsar = buildValidAsarBuffer();
  const asarSha = sha256Hex(validAsar);
  const fullSetupBytes = Buffer.from("full-nsis-installer-fallback-bytes");
  const fullSetupSha = sha256Hex(fullSetupBytes);

  const selectedAsar = selectBestAsarAsset(
    [
      {
        name: "BlushHub-App-0.2.6-e35.asar",
        browser_download_url: "https://github.com/1z1z0/BlushHub/releases/download/v0.2.6/BlushHub-App-0.2.6-e35.asar",
        size: validAsar.byteLength,
        digest: `sha256:${asarSha}`,
      },
    ],
    35,
  );
  assert.ok(selectedAsar);
  assert.equal(selectedAsar.electronMajor, 35);
  assert.equal(selectedAsar.sha256, asarSha);

  // Create a writable fake resources directory with an existing app.asar
  const tempResDir = await mkdtemp(join(tmpdir(), "blushhub-res-test-"));
  const existingAsarPath = join(tempResDir, "app.asar");
  const bogusHtmlPath = join(tempResDir, "not-an-asar.asar");
  try {
    await writeFile(existingAsarPath, validAsar);
    await writeFile(bogusHtmlPath, Buffer.from("<html>not an asar</html>"));

    assert.equal((await verifyAsarHeader(existingAsarPath)).ok, true);
    assert.equal((await verifyAsarHeader(bogusHtmlPath)).ok, false);

    // 1. Happy path: eligible packaged install with matching Electron 35 uses app.asar hot-update
    let appliedAsar = null;
    let spawnedNsis = null;
    let quitCalled = false;

    const hotUpdater = createAppUpdater({
      currentVersion: "0.2.5",
      getGatewayOrigin: () => "https://blushapi.com",
      githubGraceMs: 40,
      isPackaged: true,
      resourcesPath: tempResDir,
      electronVersion: "35.2.0",
      appExecPath: "C:\\Users\\test\\AppData\\Local\\Programs\\BlushHub\\BlushHub.exe",
      portableExecutableFile: "",
      fetcher: async (url) => {
        const str = String(url);
        if (str === "https://blushapi.com/blushhub-update.json") {
          return new Response(
            JSON.stringify({
              version: "v0.2.6",
              setup_mirror_url: "https://blushapi.com/downloads/BlushHub-Setup-0.2.6.exe",
              setup_size_bytes: fullSetupBytes.byteLength,
              setup_sha256: fullSetupSha,
              asar_file_name: "BlushHub-App-0.2.6-e35.asar",
              asar_mirror_url: "https://blushapi.com/downloads/BlushHub-App-0.2.6-e35.asar",
              asar_url: "https://github.com/1z1z0/BlushHub/releases/download/v0.2.6/BlushHub-App-0.2.6-e35.asar",
              asar_size_bytes: validAsar.byteLength,
              asar_sha256: asarSha,
              asar_electron_version: "35.2.0",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (str === "https://blushapi.com/downloads/BlushHub-App-0.2.6-e35.asar") {
          return new Response(validAsar, {
            status: 200,
            headers: { "Content-Length": String(validAsar.byteLength) },
          });
        }
        return new Response("not found", { status: 404 });
      },
      applyAsarUpdate: async (opts) => {
        appliedAsar = opts;
      },
      quitAndInstall: async (exePath, args) => {
        spawnedNsis = { exePath, args };
      },
      onAppQuit: () => {
        quitCalled = true;
      },
    });

    const checked = await hotUpdater.checkForUpdates();
    assert.equal(checked.ok, true);
    assert.equal(checked.hasUpdate, true);
    if (process.platform === "win32") {
      assert.equal(checked.status.updateMode, "asar");
      const dl = await hotUpdater.downloadAndInstall();
      assert.equal(dl.ok, true);
      assert.equal(dl.updateMode, "asar");
      assert.ok(appliedAsar);
      assert.equal(appliedAsar.targetAsarPath, existingAsarPath);
      assert.equal(spawnedNsis, null);
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(quitCalled, true);
      await rm(appliedAsar.stagedAsarPath, { force: true }).catch(() => {});
    }

    // 2. Fallback path: ASAR download fails (503 on all mirrors) -> seamlessly falls back to full NSIS Setup.exe
    let fallbackNsis = null;
    const fallbackUpdater = createAppUpdater({
      currentVersion: "0.2.5",
      getGatewayOrigin: () => "https://blushapi.com",
      githubGraceMs: 40,
      isPackaged: true,
      resourcesPath: tempResDir,
      electronVersion: "35.2.0",
      appExecPath: "C:\\Users\\test\\AppData\\Local\\Programs\\BlushHub\\BlushHub.exe",
      portableExecutableFile: "",
      fetcher: async (url) => {
        const str = String(url);
        if (str === "https://blushapi.com/blushhub-update.json") {
          return new Response(
            JSON.stringify({
              version: "v0.2.6",
              setup_mirror_url: "https://blushapi.com/downloads/BlushHub-Setup-0.2.6.exe",
              setup_size_bytes: fullSetupBytes.byteLength,
              setup_sha256: fullSetupSha,
              asar_mirror_url: "https://blushapi.com/downloads/BlushHub-App-0.2.6-e35.asar",
              asar_size_bytes: validAsar.byteLength,
              asar_sha256: asarSha,
              asar_electron_major: 35,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (str === "https://blushapi.com/downloads/BlushHub-App-0.2.6-e35.asar") {
          return new Response("temporarily unavailable", { status: 503 });
        }
        if (str === "https://blushapi.com/downloads/BlushHub-Setup-0.2.6.exe") {
          return new Response(fullSetupBytes, {
            status: 200,
            headers: { "Content-Length": String(fullSetupBytes.byteLength) },
          });
        }
        return new Response("not found", { status: 404 });
      },
      quitAndInstall: async (exePath, args) => {
        fallbackNsis = { exePath, args };
      },
    });

    await fallbackUpdater.checkForUpdates();
    if (process.platform === "win32") {
      const dl = await fallbackUpdater.downloadAndInstall();
      assert.equal(dl.ok, true);
      assert.equal(dl.updateMode, "nsis");
      assert.ok(fallbackNsis);
      assert.deepEqual(fallbackNsis.args, ["/S", "--updated", "--force-run"]);
      await rm(fallbackNsis.exePath, { force: true }).catch(() => {});
    }

    // 3. Electron major mismatch (running 34, target 35) skips ASAR and selects NSIS directly
    const mismatchUpdater = createAppUpdater({
      currentVersion: "0.2.5",
      getGatewayOrigin: () => "https://blushapi.com",
      githubGraceMs: 40,
      isPackaged: true,
      resourcesPath: tempResDir,
      electronVersion: "34.5.0",
      appExecPath: "C:\\Users\\test\\AppData\\Local\\Programs\\BlushHub\\BlushHub.exe",
      portableExecutableFile: "",
      fetcher: async (url) => {
        const str = String(url);
        if (str === "https://blushapi.com/blushhub-update.json") {
          return new Response(
            JSON.stringify({
              version: "v0.2.6",
              setup_mirror_url: "https://blushapi.com/downloads/BlushHub-Setup-0.2.6.exe",
              setup_size_bytes: fullSetupBytes.byteLength,
              setup_sha256: fullSetupSha,
              asar_mirror_url: "https://blushapi.com/downloads/BlushHub-App-0.2.6-e35.asar",
              asar_size_bytes: validAsar.byteLength,
              asar_sha256: asarSha,
              asar_electron_major: 35,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    const mismatchChecked = await mismatchUpdater.checkForUpdates();
    assert.equal(mismatchChecked.ok, true);
    assert.equal(mismatchChecked.status.updateMode, "nsis");
  } finally {
    await rm(tempResDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("background downloadUpdate stages verified update into ready phase and applyStagedUpdate re-verifies before quitting", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "blushhub-bg-update-"));
  const tempResDir = join(tempRoot, "resources");
  const tempUpdatesDir = join(tempRoot, "updates");
  const existingAsarPath = join(tempResDir, "app.asar");
  const validAsar = buildValidAsarBuffer();
  const asarSha = sha256Hex(validAsar);
  const fullSetupBytes = Buffer.from("simulated-full-setup-v0.2.11");
  const fullSetupSha = sha256Hex(fullSetupBytes);

  try {
    await writeFile(join(tempRoot, ".keep"), "");
    await import("node:fs/promises").then((fs) => fs.mkdir(tempResDir, { recursive: true }));
    await writeFile(existingAsarPath, validAsar);

    let asarDownloads = 0;
    let appliedAsar = null;
    let spawnedNsis = null;
    let quitCalled = false;

    const updater = createAppUpdater({
      currentVersion: "0.2.10",
      getGatewayOrigin: () => "https://blushapi.com",
      githubGraceMs: 40,
      isPackaged: true,
      resourcesPath: tempResDir,
      installerDirectory: tempUpdatesDir,
      electronVersion: "35.2.0",
      appExecPath: "C:\\Users\\test\\AppData\\Local\\Programs\\BlushHub\\BlushHub.exe",
      portableExecutableFile: "",
      fetcher: async (url) => {
        const str = String(url);
        if (str === "https://blushapi.com/blushhub-update.json") {
          return new Response(
            JSON.stringify({
              version: "v0.2.11",
              setup_mirror_url: "https://blushapi.com/downloads/BlushHub-Setup-0.2.11.exe",
              setup_size_bytes: fullSetupBytes.byteLength,
              setup_sha256: fullSetupSha,
              asar_file_name: "BlushHub-App-0.2.11-e35.asar",
              asar_mirror_url: "https://blushapi.com/downloads/BlushHub-App-0.2.11-e35.asar",
              asar_size_bytes: validAsar.byteLength,
              asar_sha256: asarSha,
              asar_electron_major: 35,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (str === "https://blushapi.com/downloads/BlushHub-App-0.2.11-e35.asar") {
          asarDownloads += 1;
          return new Response(validAsar, {
            status: 200,
            headers: { "Content-Length": String(validAsar.byteLength) },
          });
        }
        if (str === "https://blushapi.com/downloads/BlushHub-Setup-0.2.11.exe") {
          return new Response(fullSetupBytes, {
            status: 200,
            headers: { "Content-Length": String(fullSetupBytes.byteLength) },
          });
        }
        return new Response("not found", { status: 404 });
      },
      applyAsarUpdate: async (opts) => {
        appliedAsar = opts;
      },
      quitAndInstall: async (exePath, args) => {
        spawnedNsis = { exePath, args };
      },
      onAppQuit: () => {
        quitCalled = true;
      },
    });

    const checked = await updater.checkForUpdates({ background: true });
    assert.equal(checked.ok, true);
    assert.equal(checked.hasUpdate, true);

    if (process.platform === "win32") {
      const staged = await updater.downloadUpdate({ background: true });
      assert.equal(staged.ok, true);
      assert.equal(staged.ready, true);
      assert.equal(staged.updateMode, "asar");
      assert.equal(updater.getStatus().phase, "ready");
      assert.equal(quitCalled, false);
      assert.equal(asarDownloads, 1);

      // Re-checking the same version keeps phase=ready without re-downloading.
      const rechecked = await updater.checkForUpdates({ background: true });
      assert.equal(rechecked.ok, true);
      assert.equal(rechecked.ready, true);
      assert.equal(updater.getStatus().phase, "ready");

      // Clicking "立即重启更新" applies the staged file directly without re-downloading.
      const applied = await updater.applyStagedUpdate();
      assert.equal(applied.ok, true);
      assert.equal(applied.installing, true);
      assert.equal(applied.updateMode, "asar");
      assert.equal(asarDownloads, 1);
      assert.ok(appliedAsar);
      assert.ok(appliedAsar.stagedAsarPath.startsWith(tempUpdatesDir));
      assert.equal(spawnedNsis, null);
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(quitCalled, true);
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("applyStagedUpdate rejects tampered staged binary, recovers missing file, and respects interactive NSIS mode", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "blushhub-stage-guard-"));
  const tempResDir = join(tempRoot, "resources");
  const tempUpdatesDir = join(tempRoot, "updates");
  const existingAsarPath = join(tempResDir, "app.asar");
  const validAsar = buildValidAsarBuffer();
  const asarSha = sha256Hex(validAsar);
  const fullSetupBytes = Buffer.from("simulated-nsis-wizard-v0.2.12");
  const fullSetupSha = sha256Hex(fullSetupBytes);

  try {
    await import("node:fs/promises").then((fs) => fs.mkdir(tempResDir, { recursive: true }));
    await writeFile(existingAsarPath, validAsar);

    let asarDownloads = 0;
    let appliedAsarCount = 0;
    let nsisArgs = null;
    const mkFetcher = () => async (url) => {
      const str = String(url);
      if (str === "https://blushapi.com/blushhub-update.json") {
        return new Response(
          JSON.stringify({
            version: "v0.2.12",
            setup_mirror_url: "https://blushapi.com/downloads/BlushHub-Setup-0.2.12.exe",
            setup_size_bytes: fullSetupBytes.byteLength,
            setup_sha256: fullSetupSha,
            asar_file_name: "BlushHub-App-0.2.12-e35.asar",
            asar_mirror_url: "https://blushapi.com/downloads/BlushHub-App-0.2.12-e35.asar",
            asar_size_bytes: validAsar.byteLength,
            asar_sha256: asarSha,
            asar_electron_major: 35,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (str.endsWith(".asar")) {
        asarDownloads += 1;
        return new Response(validAsar, {
          status: 200,
          headers: { "Content-Length": String(validAsar.byteLength) },
        });
      }
      if (str.endsWith(".exe")) {
        return new Response(fullSetupBytes, {
          status: 200,
          headers: { "Content-Length": String(fullSetupBytes.byteLength) },
        });
      }
      return new Response("not found", { status: 404 });
    };

    if (process.platform === "win32") {
      // 1. Tampered staged file must be blocked and never applied.
      const tamperUpdater = createAppUpdater({
        currentVersion: "0.2.10",
        getGatewayOrigin: () => "https://blushapi.com",
        githubGraceMs: 40,
        isPackaged: true,
        resourcesPath: tempResDir,
        installerDirectory: tempUpdatesDir,
        electronVersion: "35.2.0",
        appExecPath: "C:\\Users\\test\\AppData\\Local\\Programs\\BlushHub\\BlushHub.exe",
        fetcher: mkFetcher(),
        applyAsarUpdate: async () => {
          appliedAsarCount += 1;
        },
      });
      await tamperUpdater.checkForUpdates({ background: true });
      const staged = await tamperUpdater.downloadUpdate({ background: true });
      assert.equal(staged.ok, true);
      const files = (await readdir(tempUpdatesDir)).filter((f) => f.endsWith(".asar"));
      assert.equal(files.length, 1);
      await writeFile(join(tempUpdatesDir, files[0]), Buffer.from("tampered-bytes"));

      const blocked = await tamperUpdater.applyStagedUpdate();
      assert.equal(blocked.ok, false);
      assert.equal(tamperUpdater.getStatus().phase, "error");
      assert.equal(appliedAsarCount, 0);

      // 2. Missing staged file transparently re-downloads and applies on click.
      const missingUpdater = createAppUpdater({
        currentVersion: "0.2.10",
        getGatewayOrigin: () => "https://blushapi.com",
        githubGraceMs: 40,
        isPackaged: true,
        resourcesPath: tempResDir,
        installerDirectory: tempUpdatesDir,
        electronVersion: "35.2.0",
        appExecPath: "C:\\Users\\test\\AppData\\Local\\Programs\\BlushHub\\BlushHub.exe",
        fetcher: mkFetcher(),
        applyAsarUpdate: async () => {
          appliedAsarCount += 1;
        },
      });
      await missingUpdater.checkForUpdates({ background: true });
      await missingUpdater.downloadUpdate({ background: true });
      for (const f of (await readdir(tempUpdatesDir)).filter((name) => name.endsWith(".asar"))) {
        await rm(join(tempUpdatesDir, f), { force: true });
      }
      const beforeDl = asarDownloads;
      const recovered = await missingUpdater.applyStagedUpdate();
      assert.equal(recovered.ok, true);
      assert.equal(asarDownloads, beforeDl + 1);
      assert.equal(appliedAsarCount, 1);

      // 3. Interactive wizard mode bypasses staged ASAR and launches NSIS without /S.
      const wizardUpdater = createAppUpdater({
        currentVersion: "0.2.10",
        getGatewayOrigin: () => "https://blushapi.com",
        githubGraceMs: 40,
        isPackaged: true,
        resourcesPath: tempResDir,
        installerDirectory: tempUpdatesDir,
        electronVersion: "35.2.0",
        appExecPath: "C:\\Users\\test\\AppData\\Local\\Programs\\BlushHub\\BlushHub.exe",
        fetcher: mkFetcher(),
        applyAsarUpdate: async () => {
          appliedAsarCount += 1;
        },
        quitAndInstall: async (_exe, args) => {
          nsisArgs = args;
        },
      });
      await wizardUpdater.checkForUpdates({ background: true });
      await wizardUpdater.downloadUpdate({ background: true });
      const wizardRes = await wizardUpdater.applyStagedUpdate({ interactive: true });
      assert.equal(wizardRes.ok, true);
      assert.equal(wizardRes.updateMode, "nsis");
      assert.deepEqual(nsisArgs, []);

      // 4. Background transport error stays quietly in available phase without red error.
      const quietUpdater = createAppUpdater({
        currentVersion: "0.2.10",
        getGatewayOrigin: () => "https://blushapi.com",
        githubGraceMs: 40,
        isPackaged: true,
        resourcesPath: tempResDir,
        installerDirectory: tempUpdatesDir,
        electronVersion: "35.2.0",
        appExecPath: "C:\\Users\\test\\AppData\\Local\\Programs\\BlushHub\\BlushHub.exe",
        fetcher: async (url) => {
          if (String(url).endsWith("/blushhub-update.json")) return mkFetcher()(url);
          return new Response("upstream down", { status: 503 });
        },
      });
      await quietUpdater.checkForUpdates({ background: true });
      const quietRes = await quietUpdater.downloadUpdate({ background: true });
      assert.equal(quietRes.ok, false);
      assert.equal(quietRes.background, true);
      assert.equal(quietUpdater.getStatus().phase, "available");
      assert.equal(quietUpdater.getStatus().error, null);
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
});

const windowsOnly = { skip: process.platform !== "win32" };

async function updateFixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "blushhub-update-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const updates = join(root, "updates");
  const target = join(root, "app.asar");
  await writeFile(target, "original");
  const asar = buildValidAsarBuffer();
  const setup = Buffer.from("fake NSIS");
  const manifest = {
    version: "0.2.11",
    notes: "first",
    setup_mirror_url: "/setup.exe",
    setup_size_bytes: setup.length,
    setup_sha256: sha256Hex(setup),
    asar_mirror_url: "/patch.asar",
    asar_size_bytes: asar.length,
    asar_sha256: sha256Hex(asar),
    asar_electron_major: 35,
  };
  const downloads = [];
  const launches = [];
  const fixture = { root, updates, target, asar, setup, manifest, downloads, launches };
  fixture.updater = createAppUpdater({
    currentVersion: "0.2.10",
    isPackaged: true,
    resourcesPath: root,
    installerDirectory: updates,
    electronVersion: "35.2.0",
    portableExecutableFile: "",
    appExecPath: join(root, "missing.exe"),
    fetcher: async (url, init) => {
      if (url.includes("api.github.com")) return new Response(null, { status: 503 });
      if (url.endsWith("/blushhub-update.json")) {
        await fixture.check?.();
        return Response.json(manifest);
      }
      downloads.push({ url, redirect: init.redirect });
      if (fixture.fetchAsset) return fixture.fetchAsset(url, init);
      return new Response(url.endsWith(".asar") ? asar : setup);
    },
    applyAsarUpdate: async (args) => launches.push(args),
    quitAndInstall: async (filePath, args) => launches.push({ filePath, args }),
    ...options,
  });
  return fixture;
}

test("ASAR swapper verifies the local copy, waits for exit and atomically replaces only valid bytes", windowsOnly, async (t) => {
  const f = await updateFixture(t, { applyAsarUpdate: undefined });
  const spawn = t.mock.method(childProcess, "spawn", () => {
    const child = new EventEmitter();
    child.unref = () => {};
    queueMicrotask(() => child.emit("spawn"));
    return child;
  });
  syncBuiltinESMExports();
  try {
    assert.equal((await f.updater.downloadAndInstall()).updateMode, "asar");
  } finally {
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
  const [command, args] = spawn.mock.calls[0].arguments;
  assert.equal(command, "powershell.exe");
  const arg = (key) => args[args.indexOf(key) + 1];
  const scriptPath = arg("-File");
  assert.ok(scriptPath.startsWith(f.updates));
  assert.equal(arg("-ExpectedBytes"), String(f.asar.length));
  assert.equal(arg("-ExpectedSha256"), sha256Hex(f.asar));
  const script = await readFile(scriptPath, "ascii");
  assert.match(script, /\[System\.IO\.File\]::Replace\(\$tempTarget, \$TargetAsar, \$backupAsar, \$true\)/);
  assert.doesNotMatch(script, /Move-Item -LiteralPath \$TargetAsar /);
  const staged = arg("-StagedAsar");
  const run = async (parentAlive = false, inject = "", failReplace = false) => {
    // Use the real script with bounded retries, fake relaunch and temporary files only.
    let source = script.replace("$i -lt 160", "$i -lt 1").replace("$attempt -lt 40", "$attempt -lt 5")
      .replace(/Start-Process .*/, "'relaunched'")
      .replace(/(Copy-Item .*)/, "$1\n" + inject);
    if (failReplace) {
      source = source.replace(/\[System\.IO\.File\]::Replace.*/,
        "[IO.File]::Move($TargetAsar, $backupAsar)\nthrow 'simulated replacement failure'");
    }
    await writeFile(scriptPath, source);
    const params = args.slice();
    params[params.indexOf("-ParentPid") + 1] = parentAlive ? String(process.pid) : "2147483647";
    params[params.indexOf("-AppExe") + 1] = f.target;
    return execFileSync(command, params, {
      windowsHide: true,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15000,
    }).trim();
  };
  assert.equal(await run(true), "");
  assert.equal(await readFile(f.target, "utf8"), "original");
  for (const inject of [
    "[IO.File]::AppendAllText($tempTarget, 'x')",
    "[IO.File]::WriteAllBytes($tempTarget, (New-Object byte[] $ExpectedBytes))",
  ]) {
    assert.equal(await run(false, inject), "relaunched");
    assert.equal(await readFile(f.target, "utf8"), "original");
    assert.ok(!(await readdir(f.root)).some(name => name.endsWith(".new")));
    assert.deepEqual(await readFile(staged), f.asar);
  }
  assert.equal(await run(false, "", true), "relaunched");
  assert.equal(await readFile(f.target, "utf8"), "original");
  assert.equal(await readFile(f.target + ".bak", "utf8"), "original");
  assert.deepEqual(await readFile(staged), f.asar);
  assert.equal(await run(), "relaunched");
  assert.deepEqual(await readFile(f.target), f.asar);
  await assert.rejects(readFile(staged), { code: "ENOENT" });
  await assert.rejects(readFile(f.target + ".bak"), { code: "ENOENT" });
  await rm(f.target);
  await writeFile(staged, f.asar);
  assert.equal(await run(), "relaunched");
  assert.deepEqual(await readFile(f.target), f.asar);
});

test("ASAR needs an exact positive safe length before download", windowsOnly, async (t) => {
  const f = await updateFixture(t);
  for (const size of [undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    f.manifest.asar_size_bytes = size;
    assert.equal((await f.updater.checkForUpdates()).status.updateMode, "nsis");
  }
  assert.equal((await f.updater.downloadUpdate()).updateMode, "nsis");
  assert.deepEqual(f.downloads.map(d => d.url), ["https://blushapi.com/setup.exe"]);
});

for (const method of ["downloadUpdate", "downloadAndInstall"]) {
  test(method + " blocks bad ASAR headers, hash and length without a second request", windowsOnly, async (t) => {
    for (const fault of ["header", "hash", "length", "zero", "short", "long", "truncated"]) {
      await t.test(fault, async (t) => {
        const f = await updateFixture(t);
        const bytes = fault === "header" ? Buffer.alloc(f.asar.length) : f.asar;
        f.manifest.asar_sha256 = fault === "hash" ? "a".repeat(64) : sha256Hex(bytes);
        f.manifest.asar_url = "https://github.com/other.asar";
        f.fetchAsset = () => {
          if (fault === "truncated") {
            return new Response(new ReadableStream({
              start(controller) { controller.enqueue(bytes.subarray(1)); },
              pull(controller) { controller.error(new Error("terminated")); },
            }), { headers: { "Content-Length": String(bytes.length) } });
          }
          if (fault === "long") return new Response(Buffer.concat([bytes, bytes]));
          const length = fault === "zero" ? 0 : fault === "length" ? bytes.length + 1 : bytes.length;
          return new Response(fault === "short" ? bytes.subarray(1) : bytes, {
            headers: { "Content-Length": String(length) },
          });
        };
        const result = await f.updater[method]({ background: true });
        assert.equal(result.ok, false);
        assert.equal(result.status.phase, "error");
        assert.equal(f.downloads.length, 1);
        assert.deepEqual(f.launches, []);
        assert.deepEqual(await readdir(f.updates), []);
      });
    }
  });

  test(method + " reserves the candidate before eligibility and ignores concurrent checks", windowsOnly, async (t) => {
    const f = await updateFixture(t);
    await f.updater.checkForUpdates();
    f.manifest.version = "0.2.12";
    let checks = 0;
    f.check = () => checks++;
    const pending = f.updater[method]();
    await f.updater.checkForUpdates({ background: true });
    const result = await pending;
    assert.equal(result.status.latestVersion, "0.2.11");
    assert.match(result.status.assetName, /0\.2\.11/);
    assert.equal(checks, 0);
  });
}

test("retrying a newer candidate after restoring ready shows the new version throughout download", windowsOnly, async (t) => {
  const progress = [];
  const f = await updateFixture(t, {
    onStatusChange(status) {
      if (status.phase === "downloading") progress.push(status.latestVersion);
    },
  });
  await f.updater.downloadUpdate();
  f.manifest.version = "0.2.12";
  await f.updater.checkForUpdates({ background: true });
  f.fetchAsset = () => new Response(null, { status: 503 });
  assert.equal((await f.updater.downloadUpdate({ background: true })).status.latestVersion, "0.2.11");
  progress.length = 0;
  f.fetchAsset = null;
  assert.equal((await f.updater.downloadUpdate()).status.latestVersion, "0.2.12");
  assert.deepEqual([...new Set(progress)], ["0.2.12"]);
});

test("a background check already in flight cannot relabel a download", windowsOnly, async (t) => {
  const f = await updateFixture(t);
  await f.updater.checkForUpdates();
  f.manifest.version = "0.2.12";
  const gate = Promise.withResolvers();
  f.check = () => gate.promise;
  const checking = f.updater.checkForUpdates({ background: true });
  f.fetchAsset = async () => {
    gate.resolve();
    await checking;
    return new Response(f.asar);
  };
  const result = await f.updater.downloadUpdate();
  assert.equal(result.status.latestVersion, "0.2.11");
  assert.match(result.status.assetName, /0\.2\.11/);
  assert.equal(f.updater.getStatus().latestVersion, "0.2.11");
});

test("unsafe redirect destinations are rejected before any second request, including non-OK responses", windowsOnly, async (t) => {
  for (const location of ["http://127.0.0.1/x", "https://10.0.0.1/x", "http://evil.example/x", "https://[", null]) {
    const f = await updateFixture(t);
    f.fetchAsset = () => location
      ? new Response(null, { status: 302, headers: { location } })
      : Object.defineProperty(new Response(null, { status: 503 }), "url", { value: "http://127.0.0.1" });
    const result = await f.updater.downloadUpdate({ background: true });
    assert.equal(f.downloads.length, 1);
    assert.match(result.error, /HTTPS/);
    assert.equal(result.status.phase, "error");
  }
});

test("manual redirects resolve relative locations and stop after five hops", windowsOnly, async (t) => {
  for (const loop of [false, true]) {
    const f = await updateFixture(t);
    f.manifest.asar_mirror_url = null;
    let canceled = 0;
    f.fetchAsset = () => {
      const status = [301, 302, 303, 307, 308][f.downloads.length - 1];
      if (!status && !loop) return new Response(f.setup);
      return new Response(new ReadableStream({ cancel() { canceled++; } }), {
        status: status || 302, headers: { location: "./hop" + f.downloads.length },
      });
    };
    const result = await f.updater.downloadUpdate();
    assert.equal(result.ok, !loop);
    assert.equal(f.downloads.length, 6);
    assert.equal(f.downloads[5].url, "https://blushapi.com/hop5");
    assert.ok(f.downloads.every(d => d.redirect === "manual"));
    assert.equal(canceled, loop ? 6 : 5);
  }
});

test("failed staged ASAR launch falls back to NSIS exactly once", windowsOnly, async (t) => {
  let attempts = 0;
  const f = await updateFixture(t, {
    applyAsarUpdate: () => { attempts++; throw new Error("spawn failed"); },
  });
  assert.equal((await f.updater.downloadUpdate()).ready, true);
  const result = await f.updater.applyStagedUpdate();
  assert.equal(result.ok, true);
  assert.equal(result.updateMode, "nsis");
  assert.equal(attempts, 1);
  assert.deepEqual(f.downloads.map(d => new URL(d.url).pathname), ["/patch.asar", "/setup.exe"]);
  assert.equal(f.launches.length, 1);
  assert.deepEqual(f.launches[0].args, ["/S", "--updated", "--force-run"]);
});

for (const outcome of ["503", "cancel", "success", "tamper"]) {
  test("staged update survives until its replacement verifies - " + outcome, windowsOnly, async (t) => {
    const f = await updateFixture(t);
    const first = await f.updater.downloadUpdate();
    const path = join(f.updates, (await readdir(f.updates))[0]);
    f.manifest.version = "0.2.12";
    f.manifest.notes = "second";
    const checked = await f.updater.checkForUpdates({ background: true });
    assert.equal(checked.status.phase, "available");
    assert.deepEqual(await readFile(path), f.asar);
    f.fetchAsset = async () => {
      if (outcome === "cancel") f.updater.cancelDownload();
      if (outcome === "tamper") return new Response(Buffer.alloc(f.asar.length));
      if (outcome === "success") return new Response(f.asar);
      return new Response(null, { status: 503 });
    };
    const result = await f.updater.downloadUpdate({ background: true });
    if (outcome === "success") {
      assert.equal(result.status.latestVersion, "0.2.12");
      assert.equal(result.status.phase, "ready");
      await assert.rejects(readFile(path), { code: "ENOENT" });
      return;
    }
    assert.equal(result.ok, false);
    assert.deepEqual(await readFile(path), f.asar);
    if (outcome === "tamper") {
      assert.equal(result.status.phase, "error");
      assert.match(result.error, /SHA-256/);
      return;
    }
    if (outcome === "cancel") assert.equal(result.canceled, true);
    assert.deepEqual(result.status, first.status);
    const applied = await f.updater.applyStagedUpdate();
    assert.equal(applied.ok, true);
    assert.equal(applied.status.latestVersion, "0.2.11");
    assert.equal(f.launches[0].stagedAsarPath, path);
    assert.equal(f.launches[0].expectedBytes, f.asar.length);
    assert.equal(f.launches[0].expectedSha256, sha256Hex(f.asar));
  });
}

for (const fault of ["missing", "tampered"]) {
  test("background failure never marks a " + fault + " previous file ready", windowsOnly, async (t) => {
    const f = await updateFixture(t);
    await f.updater.downloadUpdate();
    const path = join(f.updates, (await readdir(f.updates))[0]);
    f.manifest.version = "0.2.12";
    await f.updater.checkForUpdates({ background: true });
    if (fault === "missing") await rm(path);
    else await writeFile(path, Buffer.alloc(f.asar.length));
    f.fetchAsset = () => new Response(null, { status: 503 });
    const result = await f.updater.downloadUpdate({ background: true });
    assert.equal(result.status.phase, fault === "missing" ? "available" : "error");
    assert.deepEqual(f.launches, []);
  });
}

for (const mode of ["asar", "nsis"]) {
  test("beforeApply drains restarts before " + mode + " launch", windowsOnly, async (t) => {
    const events = [];
    const f = await updateFixture(t, {
      isPackaged: mode === "asar",
      beforeApply: async () => {
        events.push("waiting");
        await new Promise(resolve => setImmediate(resolve));
        events.push("idle");
      },
      applyAsarUpdate: () => events.push("asar"),
      quitAndInstall: () => events.push("nsis"),
      onAppQuit: () => events.push("quit"),
    });
    await f.updater.downloadUpdate();
    assert.deepEqual(events, []);
    assert.equal((await f.updater.applyStagedUpdate()).ok, true);
    assert.deepEqual(events, ["waiting", "idle", mode]);
  });
}

test("autoDownloadUpdates setting defaults true, validates booleans, persists, and resets", async () => {
  const { createSettingsStore, defaultSettings } = await import("../desktop/settings.mjs");
  const tempRoot = await mkdtemp(join(tmpdir(), "blushhub-autoupdate-setting-"));
  try {
    assert.equal(defaultSettings.autoDownloadUpdates, true);
    const store = createSettingsStore(join(tempRoot, "settings.json"));
    await store.load();
    assert.equal(store.getPublic().autoDownloadUpdates, true);

    const bad = await store.update({ autoDownloadUpdates: "yes" });
    assert.equal(bad.ok, false);

    const off = await store.update({ autoDownloadUpdates: false });
    assert.equal(off.ok, true);
    assert.equal(store.getPublic().autoDownloadUpdates, false);

    const reloaded = createSettingsStore(join(tempRoot, "settings.json"));
    await reloaded.load();
    assert.equal(reloaded.getPublic().autoDownloadUpdates, false);

    const reset = await reloaded.reset();
    assert.equal(reset.ok, true);
    assert.equal(reloaded.getPublic().autoDownloadUpdates, true);
  } finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
});
