import test from "node:test";
import assert from "node:assert/strict";
import { execFile as execFileCallback, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { defaultConfig } from "../src/config.mjs";
import { runtimePaths } from "../src/paths.mjs";

const execFile = promisify(execFileCallback);
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

async function waitForFile(file, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fs.access(file);
      return;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("file_wait_timeout");
}

test("actual daemon keeps a held-FD singleton lock across processes", async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-daemon-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const runtime = path.join(temp, "runtime");
  const fakeCodex = path.join(temp, "fake-codex.sh");
  await fs.writeFile(fakeCodex, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  await fs.chmod(fakeCodex, 0o700);
  const config = defaultConfig();
  config.codexBinary = fakeCodex;
  config.desktop.appPath = path.join(temp, "Missing.app");
  config.ambientCodexHome = path.join(temp, "ambient");
  config.accounts[0].home = path.join(temp, "account-1");
  config.accounts[1].home = path.join(temp, "account-2");
  config.automation.sourceDirectory = path.join(temp, "automations");
  for (const directory of [runtime, config.ambientCodexHome, ...config.accounts.map((a) => a.home)]) {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.chmod(directory, 0o700);
  }
  await fs.writeFile(runtimePaths({ CAR_RUNTIME_DIR: runtime }).config, JSON.stringify(config), { mode: 0o600 });
  const env = {
    ...process.env,
    CAR_RUNTIME_DIR: runtime,
    CAR_TEST_MODE: "1",
    CAR_TEST_APP_RUNNING: "false",
  };
  const first = spawn(process.execPath, [path.join(root, "bin", "routerctl.mjs"), "daemon"], {
    env,
    stdio: "ignore",
  });
  t.after(() => {
    if (first.exitCode === null) first.kill("SIGKILL");
  });
  await waitForFile(runtimePaths(env).state);
  await assert.rejects(
    execFile(process.execPath, [path.join(root, "bin", "routerctl.mjs"), "daemon"], {
      env,
      timeout: 3_000,
    }),
    (error) => error.code === 1 && /已经在运行/.test(error.stderr),
  );
  first.kill("SIGTERM");
  await new Promise((resolve) => first.once("exit", resolve));
  assert.equal(first.exitCode, 0);
});
