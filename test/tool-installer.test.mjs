import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { validateSettingsPatch } from "../desktop/settings.mjs";
import {
  PUBLIC_CDN_MANIFEST_URLS,
  buildDesktopShortcutEnv,
  buildDesktopShortcutSpec,
  buildMsixDeployPowerShellScript,
  createDesktopShortcut,
  createToolInstaller,
  findBundledInstaller,
  inferInstallerType,
  isTrustedInstallerUrl,
  readBuiltinManifestEntry,
  resolveRemoteManifestEntry,
  validateMirrorDownloadUrl,
  validateShortcutSpec,
  verifyFileSha256,
} from "../desktop/tool-installer.mjs";

function sha256Hex(content) {
  return createHash("sha256").update(content).digest("hex");
}

test("validateMirrorDownloadUrl allows public HTTPS OSS/COS URLs and blocks SSRF private/loopback targets", () => {
  assert.equal(
    validateMirrorDownloadUrl("https://blushhub.oss-cn-hangzhou.aliyuncs.com/pkgs/Claude-Setup.exe"),
    "https://blushhub.oss-cn-hangzhou.aliyuncs.com/pkgs/Claude-Setup.exe",
  );
  assert.equal(validateMirrorDownloadUrl("http://blushhub.oss-cn-hangzhou.aliyuncs.com/Claude.exe"), null);
  assert.equal(validateMirrorDownloadUrl("https://user:pass@example.com/Claude.exe"), null);
  assert.equal(validateMirrorDownloadUrl("https://localhost/installers.json"), null);
  assert.equal(validateMirrorDownloadUrl("https://127.0.0.1/installers.json"), null);
  assert.equal(validateMirrorDownloadUrl("https://10.0.0.8/Claude.exe"), null);
  assert.equal(validateMirrorDownloadUrl("https://172.20.1.5/Claude.exe"), null);
  assert.equal(validateMirrorDownloadUrl("https://192.168.1.10/Claude.exe"), null);
  assert.equal(validateMirrorDownloadUrl("https://169.254.169.254/latest/meta-data"), null);
  assert.equal(validateMirrorDownloadUrl("https://[::1]/installers.json"), null);
  assert.equal(validateMirrorDownloadUrl("https://[fe80::1]/installers.json"), null);
});

test("findBundledInstaller discovers offline packages from local manifest and convention filenames", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blushhub-bundled-test-"));
  try {
    const claudePayload = Buffer.from("fake-claude-installer-binary");
    const claudeSha = sha256Hex(claudePayload);
    await writeFile(join(dir, "Claude-Setup-19.39161.7-x64.exe"), claudePayload);
    await writeFile(
      join(dir, "installers.json"),
      JSON.stringify({
        packages: {
          claude: {
            version: "19.39161.7",
            fileName: "Claude-Setup-19.39161.7-x64.exe",
            sha256: claudeSha,
            installerType: "exe",
          },
        },
      }),
      "utf8",
    );

    // Convention drop-in MSIX without manifest entry
    await mkdir(join(dir, "codex", "dependencies"), { recursive: true });
    await writeFile(join(dir, "codex", "OpenAI.Codex_26.1215.8310.0_x64.msix"), "fake-msix");
    await writeFile(join(dir, "codex", "dependencies", "VCLibs.x64.appx"), "fake-dep");

    const claudeBundled = await findBundledInstaller("claude", [dir]);
    assert.ok(claudeBundled);
    assert.equal(claudeBundled.version, "19.39161.7");
    assert.equal(claudeBundled.sha256, claudeSha);
    assert.equal(claudeBundled.installerType, "exe");
    const verifyOk = await verifyFileSha256(claudeBundled.filePath, claudeBundled.sha256);
    assert.equal(verifyOk.ok, true);

    const codexBundled = await findBundledInstaller("codex", [dir]);
    assert.ok(codexBundled);
    assert.equal(codexBundled.installerType, "msix");
    assert.equal(codexBundled.dependencies.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveRemoteManifestEntry requires official 64-hex SHA-256 on domestic mirror hosts", async () => {
  const validSha = "02b453a87187ef5a3ef0d542022804f584d848ef576f74c03c21f6dcf70a546e";

  const rejectedMissingSha = await resolveRemoteManifestEntry("claude", {
    manifestUrls: ["https://blushapi.com/installers.json"],
    fetcher: async () =>
      new Response(
        JSON.stringify({
          packages: {
            claude: {
              version: "19.39161.7",
              url: "https://mirror-cn.aliyuncs.com/Claude.exe",
              // missing sha256 -> MUST reject untrusted mirror domain
            },
          },
        }),
        { status: 200 },
      ),
  });
  assert.equal(rejectedMissingSha, null);

  const acceptedWithSha = await resolveRemoteManifestEntry("codex", {
    manifestUrls: ["https://blushapi.com/installers.json"],
    fetcher: async () =>
      new Response(
        JSON.stringify({
          packages: {
            codex: {
              version: "26.1215.8310.0",
              url: "https://mirror-cn.aliyuncs.com/OpenAI.Codex_x64.msix",
              sha256: validSha,
              installerType: "msix",
            },
          },
        }),
        { status: 200 },
      ),
  });
  assert.ok(acceptedWithSha);
  assert.equal(acceptedWithSha.installerType, "msix");
  assert.equal(acceptedWithSha.sha256, validSha);
  assert.equal(inferInstallerType(acceptedWithSha.url), "msix");

  const ignoredSpaHtml = await resolveRemoteManifestEntry("codex", {
    manifestUrls: ["https://blushapi.com/installers.json"],
    fetcher: async () =>
      new Response("<!doctype html><html><body>SPA</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      }),
  });
  assert.equal(ignoredSpaHtml, null);
});

test("mirror SHA-256 mismatch aborts tampered mirror binary and settings validate installerManifestUrl", async () => {
  const badPatch = validateSettingsPatch({ installerManifestUrl: "http://insecure.example.com/installers.json" });
  assert.equal(badPatch.ok, false);

  const goodPatch = validateSettingsPatch({
    installerManifestUrl: "https://blushhub.oss-cn-hangzhou.aliyuncs.com/installers.json",
  });
  assert.equal(goodPatch.ok, true);
  assert.equal(goodPatch.value.installerManifestUrl, "https://blushhub.oss-cn-hangzhou.aliyuncs.com/installers.json");

  const emptyDir = await mkdtemp(join(tmpdir(), "blushhub-empty-installers-"));
  const events = [];
  let openedUrl = "";
  try {
    const expectedSha = sha256Hex(Buffer.from("authentic-official-binary"));
    const tamperedBytes = Buffer.from("tampered-corrupted-binary");

    const installer = createToolInstaller({
      installerDirs: [emptyDir],
      getMirrorConfig: () => ({ origin: "https://blushapi.com", manifestUrl: "" }),
      openExternal: async (url) => {
        openedUrl = url;
      },
      onProgress: (ev) => events.push(ev),
      fetcher: async (url) => {
        const str = String(url);
        if (str === "https://blushapi.com/installers.json") {
          return new Response(
            JSON.stringify({
              packages: {
                claude: {
                  version: "19.39161.7",
                  url: "https://mirror-cn.aliyuncs.com/Claude.exe",
                  sha256: expectedSha,
                },
              },
            }),
            { status: 200 },
          );
        }
        if (str === "https://mirror-cn.aliyuncs.com/Claude.exe") {
          return new Response(tamperedBytes, {
            status: 200,
            headers: { "Content-Length": String(tamperedBytes.byteLength) },
          });
        }
        // Simulate Tier-3 official fallback unreachable so we don't launch real installer in unit test
        return new Response("offline", { status: 503 });
      },
    });

    if (process.platform === "win32") {
      const res = await installer.install("claude");
      assert.equal(res.ok, false);
      assert.equal(
        events.some((e) => e.line?.includes("SHA-256 完整性校验未通过") && e.line?.includes("自动回退至官方直连通道")),
        true,
      );
    } else {
      const res = await installer.install("claude");
      assert.equal(res.ok, true);
      assert.ok(openedUrl.includes("claude.ai"));
    }
  } finally {
    await rm(emptyDir, { recursive: true, force: true });
  }
});

test("Windows desktop shortcut spec, validation, env packing, and safe PowerShell execution cover all 3 clients", async () => {
  const fakeEnv = { LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local" };

  // 1. Claude Desktop (.exe)
  const claudeSpec = buildDesktopShortcutSpec(
    "claude-desktop",
    { executablePath: "C:\\Users\\Alice\\AppData\\Local\\AnthropicClaude\\claude.exe" },
    { env: fakeEnv },
  );
  assert.equal(claudeSpec.fileName, "Claude.lnk");
  assert.equal(claudeSpec.targetPath, "C:\\Users\\Alice\\AppData\\Local\\AnthropicClaude\\claude.exe");
  assert.equal(claudeSpec.arguments, "");
  assert.equal(validateShortcutSpec(claudeSpec).ok, true);

  // 2. Google Antigravity (.exe fallback default)
  const agySpec = buildDesktopShortcutSpec("antigravity", null, { env: fakeEnv });
  assert.equal(agySpec.fileName, "Antigravity.lnk");
  assert.match(agySpec.targetPath, /Programs[\\/]Antigravity[\\/]Antigravity\.exe$/);
  assert.equal(validateShortcutSpec(agySpec).ok, true);

  // 3. OpenAI Codex (MSIX shell:AppsFolder)
  const codexMsixSpec = buildDesktopShortcutSpec(
    "codex",
    { aumid: "OpenAI.Codex_12345abcde!App" },
    { env: fakeEnv },
  );
  assert.equal(codexMsixSpec.fileName, "Codex.lnk");
  assert.equal(codexMsixSpec.targetPath, "explorer.exe");
  assert.equal(codexMsixSpec.arguments, "shell:AppsFolder\\OpenAI.Codex_12345abcde!App");
  assert.equal(validateShortcutSpec(codexMsixSpec).ok, true);

  // 4. Security validation rejects injection attempts / control chars / path traversal
  assert.equal(
    validateShortcutSpec({ ...claudeSpec, fileName: "..\\evil.lnk" }).ok,
    false,
  );
  assert.equal(
    validateShortcutSpec({ ...claudeSpec, targetPath: "C:\\foo.exe\nStart-Process calc" }).ok,
    false,
  );
  assert.equal(
    validateShortcutSpec({ ...codexMsixSpec, arguments: "shell:AppsFolder\\App; calc.exe" }).ok,
    false,
  );

  // 5. Env-var parameter passing never interpolates target paths into PowerShell script
  const envMap = buildDesktopShortcutEnv(codexMsixSpec, "C:\\Users\\Alice\\Desktop");
  assert.equal(envMap.__BLUSHHUB_LNK_NAME, "Codex.lnk");
  assert.equal(envMap.__BLUSHHUB_LNK_TARGET, "explorer.exe");
  assert.equal(envMap.__BLUSHHUB_LNK_ARGS, "shell:AppsFolder\\OpenAI.Codex_12345abcde!App");

  let invoked = null;
  const created = await createDesktopShortcut("codex", {
    platform: "win32",
    env: fakeEnv,
    desktopDir: "C:\\Users\\Alice\\Desktop",
    detectedTool: { aumid: "OpenAI.Codex_12345abcde!App" },
    runCommand: async (command, args, opts) => {
      invoked = { command, args, env: opts.env };
      return { ok: true, code: 0, stdout: "C:\\Users\\Alice\\Desktop\\Codex.lnk", stderr: "" };
    },
  });
  assert.equal(created.ok, true);
  assert.equal(created.shortcutPath, "C:\\Users\\Alice\\Desktop\\Codex.lnk");
  assert.equal(invoked.command, "powershell.exe");
  // Static PowerShell script must NOT contain interpolated target values
  assert.equal(invoked.args.join(" ").includes("OpenAI.Codex_12345abcde"), false);
  assert.equal(invoked.env.__BLUSHHUB_LNK_ARGS, "shell:AppsFolder\\OpenAI.Codex_12345abcde!App");
});

test("PUBLIC_CDN_MANIFEST_URLS and builtin default-installers.json cover all 3 clients without winget", async () => {
  assert.equal(PUBLIC_CDN_MANIFEST_URLS.length >= 3, true);
  assert.equal(PUBLIC_CDN_MANIFEST_URLS[0].startsWith("https://fastly.jsdelivr.net/"), true);

  for (const target of ["codex", "claude", "antigravity"]) {
    const entry = await readBuiltinManifestEntry(target);
    assert.ok(entry, `builtin manifest must contain ${target}`);
    assert.equal(entry.url.startsWith("https://"), true);
    if (target !== "codex") {
      assert.equal(typeof entry.sha256 === "string" && entry.sha256.length === 64, true);
    }
    assert.equal(isTrustedInstallerUrl(entry.url), true);
  }
  assert.equal(isTrustedInstallerUrl("https://storage.googleapis.com/untrusted-bucket/evil.exe"), false);
  assert.equal(isTrustedInstallerUrl("https://storage.googleapis.com/antigravity-public/antigravity-hub/1.0/Antigravity.exe"), true);
});

test("buildMsixDeployPowerShellScript forces Codex MSIX onto Windows system volume when default volume is off-C", () => {
  const script = buildMsixDeployPowerShellScript();
  assert.doesNotMatch(script, /ForceApplicationShutdown/);
  assert.match(script, /__BLUSHHUB_FORCE_SYSTEM_VOLUME/);
  assert.match(script, /Get-AppxVolume/);
  assert.match(script, /IsSystemVolume/);
  assert.match(script, /Get-AppxDefaultVolume/);
  assert.match(script, /Move-AppxPackage/);
  assert.match(script, /\$addParams\.Volume\s*=\s*\$targetVolume/);
  assert.match(script, /Add-AppxPackage\s+@addParams/);
});

test("beforeDeploy gates local and bundled installs after digest verification", { skip: process.platform !== "win32" }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "bh-deploy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fileName = "Claude-Setup-1.exe";
  const file = join(dir, fileName);
  const installer = createToolInstaller({ installerDirs: [dir] });
  let calls = 0;
  const beforeDeploy = async deploy => {
    assert.equal(typeof deploy, "function");
    calls++;
    return { ok: false, canceled: true };
  };
  await writeFile(join(dir, "installers.json"), JSON.stringify({
    packages: { claude: { fileName, sha256: sha256Hex("verified"), installerType: "exe" } },
  }));
  await writeFile(file, "invalid");
  assert.equal((await installer.install("claude", { beforeDeploy })).ok, false);
  assert.equal(calls, 0);
  await writeFile(file, "verified");
  assert.equal((await installer.install("claude", { beforeDeploy })).canceled, true);
  assert.equal((await installer.installFromLocalFile("claude", file, { beforeDeploy })).canceled, true);
  assert.equal(calls, 2);
});
