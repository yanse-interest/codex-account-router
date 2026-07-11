import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defaultConfig, initializeRuntime, loadRuntime, mutateConfig } from "../src/config.mjs";
import { acquireProcessLock } from "../src/lock.mjs";

test("cross-process lock is held by an open FD until release", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-lock-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const lockPath = path.join(root, "held.lock");
  const first = await acquireProcessLock(lockPath);
  await assert.rejects(acquireProcessLock(lockPath), /operation_locked/);
  await first.release();
  const second = await acquireProcessLock(lockPath);
  await second.release();
});

test("concurrent config mutations serialize without lost updates", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-config-lock-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runtime = path.join(root, "runtime");
  const projectConfig = path.join(root, "config.json");
  const config = defaultConfig();
  config.ambientCodexHome = path.join(root, "ambient");
  config.accounts[0].home = path.join(root, "account-1");
  config.accounts[1].home = path.join(root, "account-2");
  config.automation.sourceDirectory = path.join(root, "automations");
  await fs.writeFile(projectConfig, JSON.stringify(config));
  const env = { ...process.env, CAR_RUNTIME_DIR: runtime };
  await initializeRuntime({ env, projectConfig });

  await Promise.all([
    mutateConfig(async (current) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      current.paused = true;
    }, env),
    mutateConfig((current) => {
      current.accounts[0].label = "串行更新";
    }, env),
  ]);
  const result = (await loadRuntime(env)).config;
  assert.equal(result.paused, true);
  assert.equal(result.accounts[0].label, "串行更新");
});
