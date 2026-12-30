import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
      const { readdir } = await import("node:fs/promises");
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
