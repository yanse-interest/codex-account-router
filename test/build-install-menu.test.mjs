import test from "node:test";
import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { ROUTER_BUILD } from "../src/build.mjs";
import { ROUTER_VERSION } from "../src/build.mjs";

const execFile = promisify(execFileCallback);
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const app = path.join(root, "build", "Codex Account Router.app");

test("menu build is clean and passes strict deep signature verification", async () => {
  await execFile("/bin/sh", [path.join(root, "scripts", "build-menu-app.sh")], {
    cwd: root,
    timeout: 60_000,
  });
  await execFile("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  await fs.access(path.join(app, "Contents", "MacOS", "CodexAccountRouterMenu"), fs.constants.X_OK);
  const icon = path.join(app, "Contents", "Resources", "AppIcon.icns");
  await fs.access(icon);
  const { stdout: iconName } = await execFile("/usr/bin/plutil", [
    "-extract", "CFBundleIconFile", "raw", "-o", "-", path.join(app, "Contents", "Info.plist"),
  ]);
  assert.equal(iconName.trim(), "AppIcon");
  const { stdout: iconInfo } = await execFile("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", icon]);
  assert.match(iconInfo, /pixelWidth: 1024/);
  assert.match(iconInfo, /pixelHeight: 1024/);
  const menuSource = await fs.readFile(path.join(root, "menu", "CodexAccountRouterMenu.m"), "utf8");
  assert.match(menuSource, /taskRunning/);
  assert.match(menuSource, /refreshPending/);
  assert.match(menuSource, /selector:@selector\(refreshLocalState\)/);
  assert.match(menuSource, /selector:@selector\(refreshCompatibilityInBackground\)/);
  assert.match(menuSource, /@"compatibility", @"check", @"--json"/);
  assert.match(menuSource, /runRouter:@\[@"refresh", @"--json"\] showFailure:YES/);
  assert.doesNotMatch(menuSource, /selector:@selector\(refreshInBackground\)/);
  assert.match(menuSource, /CAR_INTERACTIVE_PARENT_PID/);
  assert.match(menuSource, /isKindOfClass:NSNumber\.class/);
  assert.match(menuSource, /return \[NSString stringWithFormat:@"⇄ 5h%@", shortWindow \? CARRemainingText\(shortWindow\) : @"--"\]/);
  assert.match(menuSource, /CARLastReadTitle/);
  assert.doesNotMatch(menuSource, /\/Users\//);
  assert.match(menuSource, /CAR_ROUTERCTL_PATH/);
  assert.match(menuSource, /主动提醒：已发送/);
  assert.match(menuSource, /验证更新并继续使用/);
  assert.match(menuSource, /检测到版本更新，待验证/);
  assert.match(menuSource, /@"compatibility", @"renew", @"--quit-app", @"--reopen"/);
  assert.doesNotMatch(menuSource, /主动提醒：已发送，可从上方安全切换/);
  assert.doesNotMatch(menuSource, /主动提醒：已发送，等待新鲜额度复核/);
  const { stdout: masterInfo } = await execFile("/usr/bin/sips", [
    "-g", "pixelWidth", "-g", "pixelHeight", "-g", "hasAlpha", path.join(root, "resources", "AppIcon.png"),
  ]);
  assert.match(masterInfo, /pixelWidth: 1024/);
  assert.match(masterInfo, /pixelHeight: 1024/);
  assert.match(masterInfo, /hasAlpha: yes/);
  const installSource = await fs.readFile(path.join(root, "scripts", "install-user.sh"), "utf8");
  assert.match(installSource, /com\.shiba\.codex-account-router/);
  assert.match(installSource, /rollback-packages\/legacy-launchagents/);
  assert.match(installSource, /LEGACY_BOOTED_OUT/);
  assert.match(installSource, /NEW_AGENT_READY/);
  assert.doesNotMatch(installSource, /launchctl bootstrap [^\n]*PLIST_DEST/);
});

test("authoritative package, lockfile and app metadata use one release version", async () => {
  const packageJson = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
  const lockfile = JSON.parse(await fs.readFile(path.join(root, "package-lock.json"), "utf8"));
  const { stdout: appVersion } = await execFile("/usr/bin/plutil", [
    "-extract", "CFBundleShortVersionString", "raw", "-o", "-",
    path.join(root, "resources", "Info.plist"),
  ]);
  assert.equal(packageJson.version, ROUTER_VERSION);
  assert.equal(lockfile.version, ROUTER_VERSION);
  assert.equal(lockfile.packages[""].version, ROUTER_VERSION);
  assert.equal(appVersion.trim(), ROUTER_VERSION);
});

test("isolated install replaces the whole app and removes legacy scheduler files", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-install-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const destination = path.join(home, "Applications", "Codex Account Router.app");
  const oldRouter = path.join(destination, "Contents", "Resources", "router");
  await fs.mkdir(path.join(oldRouter, "src"), { recursive: true });
  for (const legacy of ["scheduler.mjs", "automation.mjs", "chrome-smoke.mjs", "assets.mjs"]) {
    await fs.writeFile(path.join(oldRouter, "src", legacy), "legacy");
  }
  await fs.writeFile(path.join(oldRouter, "old-schema.json"), "{}");

  await execFile("/bin/sh", [path.join(root, "scripts", "install-user.sh")], {
    cwd: root,
    env: {
      ...process.env,
      CAR_INSTALL_HOME: home,
      CAR_INSTALL_SKIP_BUILD: "1",
      CAR_INSTALL_SKIP_ACTIVATE: "1",
    },
    timeout: 60_000,
  });
  await execFile("/usr/bin/codesign", ["--verify", "--deep", "--strict", destination]);
  for (const legacy of ["scheduler.mjs", "automation.mjs", "chrome-smoke.mjs", "assets.mjs", "old-schema.json"]) {
    const matches = [];
    async function walk(directory) {
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) await walk(file);
        else if (entry.name === legacy) matches.push(file);
      }
    }
    await walk(path.join(destination, "Contents", "Resources", "router"));
    assert.deepEqual(matches, []);
  }
  const runtime = path.join(home, "Library", "Application Support", "CodexAccountRouter");
  const config = JSON.parse(await fs.readFile(path.join(runtime, "config.json"), "utf8"));
  assert.equal(config.routerBuild, ROUTER_BUILD);
  assert.equal(config.desktop.autoSwitchWhenSafe, false);
  assert.equal(config.desktop.approvedRouterBuild, null);
  assert.equal((await fs.stat(path.join(runtime, "routerd.stdout.log"))).mode & 0o077, 0);
  const plist = await fs.readFile(
    path.join(home, "Library", "LaunchAgents", "io.github.yanse-interest.codex-account-router.plist"),
    "utf8",
  );
  assert.match(plist, /<key>Umask<\/key>\s*<integer>63<\/integer>/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<false\/>/);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<false\/>/);
  assert.match(plist, /<key>Disabled<\/key>\s*<true\/>/);
});

test("isolated install fault after replacement restores the previous whole app", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-install-rollback-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const destination = path.join(home, "Applications", "Codex Account Router.app");
  const sentinel = path.join(destination, "Contents", "old-install-sentinel");
  await fs.mkdir(path.dirname(sentinel), { recursive: true });
  await fs.writeFile(sentinel, "old-install");
  await assert.rejects(
    execFile("/bin/sh", [path.join(root, "scripts", "install-user.sh")], {
      cwd: root,
      env: {
        ...process.env,
        CAR_INSTALL_HOME: home,
        CAR_INSTALL_SKIP_BUILD: "1",
        CAR_INSTALL_SKIP_ACTIVATE: "1",
        CAR_INSTALL_TEST_MODE: "1",
        CAR_INSTALL_TEST_FAIL_AFTER_REPLACE: "1",
      },
      timeout: 60_000,
    }),
    (error) => error.code === 70,
  );
  assert.equal(await fs.readFile(sentinel, "utf8"), "old-install");
  await assert.rejects(
    fs.access(path.join(destination, "Contents", "MacOS", "CodexAccountRouterMenu")),
    { code: "ENOENT" },
  );
});
