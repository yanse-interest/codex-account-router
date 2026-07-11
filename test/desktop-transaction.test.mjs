import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defaultConfig } from "../src/config.mjs";
import {
  readDesktopCurrent,
  recoverDesktopTransaction,
  switchDesktopAccount,
} from "../src/desktop.mjs";
import { runtimePaths } from "../src/paths.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-switch-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = defaultConfig();
  config.ambientCodexHome = path.join(root, "ambient");
  config.accounts[0].home = path.join(root, "account-1");
  config.accounts[1].home = path.join(root, "account-2");
  for (const directory of [config.ambientCodexHome, ...config.accounts.map((a) => a.home)]) {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.chmod(directory, 0o700);
  }
  await fs.writeFile(path.join(config.ambientCodexHome, "auth.json"), "auth-one", { mode: 0o600 });
  await fs.writeFile(path.join(config.accounts[0].home, "auth.json"), "auth-one", { mode: 0o600 });
  await fs.writeFile(path.join(config.accounts[1].home, "auth.json"), "auth-two", { mode: 0o600 });
  const env = {
    ...process.env,
    CAR_RUNTIME_DIR: path.join(root, "runtime"),
    CAR_TEST_MODE: "1",
    CAR_TEST_APP_RUNNING: "false",
  };
  await fs.mkdir(env.CAR_RUNTIME_DIR, { recursive: true, mode: 0o700 });
  await fs.chmod(env.CAR_RUNTIME_DIR, 0o700);
  await fs.writeFile(
    runtimePaths(env).desktopCurrent,
    JSON.stringify({ accountId: "account-1", updatedAt: new Date().toISOString() }),
    { mode: 0o600 },
  );
  const identityReader = async () => {
    const opaque = await fs.readFile(path.join(config.ambientCodexHome, "auth.json"), "utf8");
    return { accountId: opaque === "auth-one" ? "account-1" : "account-2" };
  };
  const compatibilityChecker = async () => ({
    bundleMatches: true,
    buildMatches: true,
    approved: true,
  });
  return { root, config, env, identityReader, compatibilityChecker };
}

test("switch transaction durably updates the current slot and desktop mapping", async (t) => {
  const f = await fixture(t);
  const result = await switchDesktopAccount(f.config, "account-2", {
    env: f.env,
    identityReader: f.identityReader,
    compatibilityChecker: f.compatibilityChecker,
  });
  assert.equal(result.switched, true);
  assert.equal(await fs.readFile(path.join(f.config.accounts[0].home, "auth.json"), "utf8"), "auth-one");
  assert.equal(await fs.readFile(path.join(f.config.ambientCodexHome, "auth.json"), "utf8"), "auth-two");
  assert.equal((await readDesktopCurrent(f.env)).accountId, "account-2");
  await assert.rejects(fs.access(runtimePaths(f.env).desktopTransaction), { code: "ENOENT" });
});

for (const phase of [
  "prepared",
  "target_staged",
  "current_slot_synced",
  "ambient_backed_up",
  "target_installed",
  "mapping_updated",
  "committed",
]) {
  test(`recovers a simulated crash after ${phase}`, async (t) => {
    const f = await fixture(t);
    const faultEnv = { ...f.env, CAR_FAULT_AFTER_PHASE: phase };
    await assert.rejects(
      switchDesktopAccount(f.config, "account-2", {
        env: faultEnv,
        identityReader: f.identityReader,
        compatibilityChecker: f.compatibilityChecker,
      }),
      (error) => error.code === "CAR_SIMULATED_CRASH",
    );
    const recovered = await recoverDesktopTransaction(f.config, {
      env: faultEnv,
      identityReader: f.identityReader,
    });
    const committed = phase === "committed";
    assert.equal(recovered.outcome, committed ? "committed" : "rolled_back");
    assert.equal(
      await fs.readFile(path.join(f.config.ambientCodexHome, "auth.json"), "utf8"),
      committed ? "auth-two" : "auth-one",
    );
    assert.equal((await readDesktopCurrent(faultEnv)).accountId, committed ? "account-2" : "account-1");
    const residue = (await fs.readdir(f.config.ambientCodexHome))
      .filter((name) => name.includes(".router-"));
    assert.deepEqual(residue, []);
  });
}

test("stale desktop mapping fails before any auth writeback", async (t) => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.config.ambientCodexHome, "auth.json"), "auth-two", { mode: 0o600 });
  await assert.rejects(
    switchDesktopAccount(f.config, "account-2", {
      env: f.env,
      identityReader: f.identityReader,
      compatibilityChecker: f.compatibilityChecker,
    }),
    /desktop_mapping_stale/,
  );
  assert.equal(await fs.readFile(path.join(f.config.accounts[0].home, "auth.json"), "utf8"), "auth-one");
});

test("orphaned sensitive stage without a journal fails closed", async (t) => {
  const f = await fixture(t);
  await fs.writeFile(
    path.join(f.config.ambientCodexHome, ".auth.json.orphan.router-stage"),
    "opaque",
    { mode: 0o600 },
  );
  await assert.rejects(
    recoverDesktopTransaction(f.config, { env: f.env, identityReader: f.identityReader }),
    /orphaned_auth_transaction_files/,
  );
});

test("missing rollback in a post-backup phase is treated as ambiguous and preserved", async (t) => {
  const f = await fixture(t);
  const faultEnv = { ...f.env, CAR_FAULT_AFTER_PHASE: "target_installed" };
  await assert.rejects(
    switchDesktopAccount(f.config, "account-2", {
      env: faultEnv,
      identityReader: f.identityReader,
      compatibilityChecker: f.compatibilityChecker,
    }),
    (error) => error.code === "CAR_SIMULATED_CRASH",
  );
  const journal = JSON.parse(await fs.readFile(runtimePaths(f.env).desktopTransaction, "utf8"));
  await fs.unlink(journal.paths.rollback);
  await assert.rejects(
    recoverDesktopTransaction(f.config, { env: faultEnv, identityReader: f.identityReader }),
    /transaction_recovery_ambiguous/,
  );
  await fs.access(runtimePaths(f.env).desktopTransaction);
});
