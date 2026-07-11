import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ROUTER_BUILD } from "../src/build.mjs";
import { defaultConfig, initializeRuntime, loadRuntime } from "../src/config.mjs";
import { getInstalledVersions, verifyCompatibilitySmokeEvidence } from "../src/desktop.mjs";
import { runtimePaths } from "../src/paths.mjs";

test("install-time build migration forces auto off, clears approvals and deletes old smoke", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-build-migrate-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runtime = path.join(root, "runtime");
  await fs.mkdir(runtime, { recursive: true, mode: 0o700 });
  await fs.chmod(runtime, 0o700);
  const config = defaultConfig();
  config.routerBuild = "0.1.0+old";
  config.desktop.autoSwitchWhenSafe = true;
  config.desktop.approvedAppVersion = "old-app";
  config.desktop.approvedCodexVersion = "old-codex";
  config.desktop.approvedRouterBuild = "0.1.0+old";
  config.ambientCodexHome = path.join(root, "ambient");
  config.accounts[0].home = path.join(root, "account-1");
  config.accounts[1].home = path.join(root, "account-2");
  const projectConfig = path.join(root, "project-config.json");
  await fs.writeFile(projectConfig, JSON.stringify(config));
  const env = { ...process.env, CAR_RUNTIME_DIR: runtime };
  await fs.writeFile(runtimePaths(env).compatibilitySmoke, JSON.stringify({ routerBuild: "old" }));
  await initializeRuntime({ env, projectConfig });
  const migrated = (await loadRuntime(env)).config;
  assert.equal(migrated.routerBuild, ROUTER_BUILD);
  assert.equal(migrated.desktop.autoSwitchWhenSafe, false);
  assert.equal(migrated.desktop.approvedAppVersion, null);
  assert.equal(migrated.desktop.approvedCodexVersion, null);
  assert.equal(migrated.desktop.approvedRouterBuild, null);
  await assert.rejects(fs.access(runtimePaths(env).compatibilitySmoke), { code: "ENOENT" });
});

test("compatibility approval evidence must cover both directions for this build and versions", async (t) => {
  const codexBinary = "/Applications/ChatGPT.app/Contents/Resources/codex";
  try {
    await fs.access(codexBinary, fs.constants.X_OK);
  } catch {
    t.skip("bundled Codex unavailable");
    return;
  }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-smoke-evidence-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const env = { ...process.env, CAR_RUNTIME_DIR: path.join(root, "runtime") };
  await fs.mkdir(env.CAR_RUNTIME_DIR, { recursive: true, mode: 0o700 });
  const config = defaultConfig();
  const installed = await getInstalledVersions(config);
  const evidence = {
    version: 1,
    routerBuild: ROUTER_BUILD,
    installed,
    directions: {
      "account-1->account-2": { completedAt: new Date().toISOString() },
    },
  };
  await fs.writeFile(runtimePaths(env).compatibilitySmoke, JSON.stringify(evidence), { mode: 0o600 });
  await assert.rejects(verifyCompatibilitySmokeEvidence(config, { env }), /bidirectional_smoke_required/);
  evidence.directions["account-2->account-1"] = { completedAt: new Date().toISOString() };
  await fs.writeFile(runtimePaths(env).compatibilitySmoke, JSON.stringify(evidence), { mode: 0o600 });
  assert.equal((await verifyCompatibilitySmokeEvidence(config, { env })).bidirectionalSmoke, true);
  evidence.routerBuild = "old-build";
  await fs.writeFile(runtimePaths(env).compatibilitySmoke, JSON.stringify(evidence), { mode: 0o600 });
  await assert.rejects(verifyCompatibilitySmokeEvidence(config, { env }), /bidirectional_smoke_required/);
});
