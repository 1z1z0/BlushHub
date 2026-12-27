import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  compareSemver,
  createAppUpdater,
  parseSemverParts,
  selectBestWindowsAsset,
} from "../desktop/app-updater.mjs";

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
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
