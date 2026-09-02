import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ROUTER_BUILD } from "../src/build.mjs";
import { defaultConfig, initializeRuntime, loadRuntime } from "../src/config.mjs";
import {
  appUpdateRenewalEligibility,
  checkCompatibility,
  getInstalledVersions,
  renewCompatibilityForAppUpdate,
  verifyCompatibilitySmokeEvidence,
  verifyTrustedAppSignature,
} from "../src/desktop.mjs";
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

test("the allowlisted predecessor approval is retained only as renewal provenance", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-renewal-provenance-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runtime = path.join(root, "runtime");
  await fs.mkdir(runtime, { recursive: true, mode: 0o700 });
  const predecessor = "0.7.4+20260802.automation-policy.1";
  const config = defaultConfig();
  config.routerBuild = predecessor;
  config.desktop.autoSwitchWhenSafe = true;
  config.desktop.approvedAppVersion = "approved-app";
  config.desktop.approvedCodexVersion = "approved-codex";
  config.desktop.approvedRouterBuild = predecessor;
  config.ambientCodexHome = path.join(root, "ambient");
  config.accounts[0].home = path.join(root, "account-1");
  config.accounts[1].home = path.join(root, "account-2");
  const projectConfig = path.join(root, "project-config.json");
  await fs.writeFile(projectConfig, JSON.stringify(config));
  const env = { ...process.env, CAR_RUNTIME_DIR: runtime };
  await fs.writeFile(runtimePaths(env).compatibilitySmoke, JSON.stringify({ routerBuild: predecessor }));

  await initializeRuntime({ env, projectConfig });
  const migrated = (await loadRuntime(env)).config;
  assert.equal(migrated.routerBuild, ROUTER_BUILD);
  assert.equal(migrated.desktop.autoSwitchWhenSafe, false);
  assert.equal(migrated.desktop.approvedAppVersion, "approved-app");
  assert.equal(migrated.desktop.approvedCodexVersion, "approved-codex");
  assert.equal(migrated.desktop.approvedRouterBuild, predecessor);
  await assert.rejects(fs.access(runtimePaths(env).compatibilitySmoke), { code: "ENOENT" });

  const sameAppAndCodexCompatibility = await checkCompatibility(migrated, {
    installedVersions: async () => ({
      bundleIdentifier: migrated.desktop.bundleIdentifier,
      appVersion: "approved-app",
      codexVersion: "approved-codex",
      routerBuild: ROUTER_BUILD,
    }),
  });
  assert.equal(sameAppAndCodexCompatibility.approved, false);
  assert.equal(sameAppAndCodexCompatibility.renewalEligible, true);
  assert.equal(sameAppAndCodexCompatibility.renewalReasonCode, "router_build_changed");

  const compatibility = await checkCompatibility(migrated, {
    installedVersions: async () => ({
      bundleIdentifier: migrated.desktop.bundleIdentifier,
      appVersion: "updated-app",
      codexVersion: "updated-codex",
      routerBuild: ROUTER_BUILD,
    }),
  });
  assert.equal(compatibility.approved, false);
  assert.equal(compatibility.renewalEligible, true);
  assert.equal(compatibility.renewalReasonCode, "router_build_app_and_codex_versions_changed");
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

test("an official App or bundled Codex update exposes renewal without weakening build gates", async () => {
  const config = defaultConfig();
  config.desktop.approvedAppVersion = "old-app";
  config.desktop.approvedCodexVersion = "codex-stable";
  config.desktop.approvedRouterBuild = ROUTER_BUILD;
  const installed = {
    bundleIdentifier: config.desktop.bundleIdentifier,
    appVersion: "new-app",
    codexVersion: "codex-stable",
    routerBuild: ROUTER_BUILD,
  };
  assert.deepEqual(appUpdateRenewalEligibility(config, installed), {
    eligible: true,
    reasonCode: "app_version_changed",
  });
  const compatibility = await checkCompatibility(config, {
    installedVersions: async () => installed,
  });
  assert.equal(compatibility.approved, false);
  assert.equal(compatibility.renewalEligible, true);
  assert.equal(compatibility.reasonCode, "compatibility_renewal_available");

  installed.codexVersion = "codex-changed";
  assert.deepEqual(appUpdateRenewalEligibility(config, installed), {
    eligible: true,
    reasonCode: "app_and_codex_versions_changed",
  });
  const appAndCodexUpdate = await checkCompatibility(config, {
    installedVersions: async () => installed,
  });
  assert.equal(appAndCodexUpdate.renewalEligible, true);
  assert.equal(appAndCodexUpdate.renewalReasonCode, "app_and_codex_versions_changed");

  installed.appVersion = "old-app";
  assert.deepEqual(appUpdateRenewalEligibility(config, installed), {
    eligible: true,
    reasonCode: "codex_version_changed",
  });

  installed.codexVersion = "codex-stable";
  assert.deepEqual(appUpdateRenewalEligibility(config, installed), {
    eligible: false,
    reasonCode: "approved_versions_unchanged",
  });

  config.desktop.approvedRouterBuild = "old-router";
  installed.appVersion = "new-app";
  const blocked = await checkCompatibility(config, {
    installedVersions: async () => installed,
  });
  assert.equal(blocked.renewalEligible, false);
  assert.equal(blocked.renewalReasonCode, "approved_router_build_changed");
});

test("renewal requires a valid signature identity", async () => {
  const config = defaultConfig();
  assert.deepEqual(
    await verifyTrustedAppSignature(config, {
      signatureInspector: async () => ({
        identifier: config.desktop.bundleIdentifier,
        teamIdentifier: config.desktop.expectedTeamIdentifier,
      }),
    }),
    {
      identifier: config.desktop.bundleIdentifier,
      teamIdentifier: config.desktop.expectedTeamIdentifier,
    },
  );
  await assert.rejects(
    verifyTrustedAppSignature(config, {
      signatureInspector: async () => ({
        identifier: config.desktop.bundleIdentifier,
        teamIdentifier: "unexpected-team",
      }),
    }),
    /app_signature_team_mismatch/,
  );
  await assert.rejects(
    verifyTrustedAppSignature(config, {
      signatureInspector: async () => {
        throw new Error("invalid signature");
      },
    }),
    /app_signature_invalid/,
  );
});

test("App update renewal round-trips accounts, returns to the original and keeps auto off", async () => {
  const config = defaultConfig();
  config.desktop.approvedAppVersion = "old-app";
  config.desktop.approvedCodexVersion = "codex-stable";
  config.desktop.approvedRouterBuild = ROUTER_BUILD;
  config.desktop.autoSwitchWhenSafe = true;
  const calls = [];
  let desktopAccountId = "account-2";
  const installed = {
    bundleIdentifier: config.desktop.bundleIdentifier,
    appVersion: "new-app",
    codexVersion: "codex-stable",
    routerBuild: ROUTER_BUILD,
  };
  const result = await renewCompatibilityForAppUpdate(config, {
    compatibilityChecker: async () => ({ renewalEligible: true }),
    signatureVerifier: async () => ({ verified: true }),
    appRunning: async () => false,
    desktopReader: async () => ({ accountId: desktopAccountId }),
    switcher: async (_config, target, options) => {
      calls.push({ target, options });
      desktopAccountId = target;
      return { switched: true, accountId: target };
    },
    smokeVerifier: async () => ({ installed, bidirectionalSmoke: true }),
  });
  assert.deepEqual(calls.map((call) => call.target), ["account-1", "account-2"]);
  assert.ok(calls.every((call) => call.options.requireApprovedVersion === false));
  assert.ok(calls.every((call) => call.options.smokeTest === true));
  assert.equal(result.originalAccountId, "account-2");
  assert.equal(config.desktop.approvedAppVersion, "new-app");
  assert.equal(config.desktop.approvedCodexVersion, "codex-stable");
  assert.equal(config.desktop.approvedRouterBuild, ROUTER_BUILD);
  assert.equal(config.desktop.autoSwitchWhenSafe, false);
});

test("renewal can gracefully quit a running App when explicitly requested", async () => {
  const config = defaultConfig();
  const calls = [];
  let running = true;
  let desktopAccountId = "account-1";
  await renewCompatibilityForAppUpdate(config, {
    compatibilityChecker: async () => ({ renewalEligible: true }),
    signatureVerifier: async () => ({ verified: true }),
    appRunning: async () => running,
    quitRunningApp: true,
    quitApp: async () => {
      calls.push("quit");
      running = false;
    },
    desktopReader: async () => ({ accountId: desktopAccountId }),
    switcher: async (_config, target) => {
      calls.push(target);
      desktopAccountId = target;
      return { switched: true, accountId: target };
    },
    smokeVerifier: async () => ({
      installed: {
        appVersion: "new-app",
        codexVersion: "new-codex",
      },
      bidirectionalSmoke: true,
    }),
  });
  assert.deepEqual(calls, ["quit", "account-2", "account-1"]);
});

test("renewal never quits a running App without explicit authorization", async () => {
  const config = defaultConfig();
  let quitCalled = false;
  await assert.rejects(
    renewCompatibilityForAppUpdate(config, {
      compatibilityChecker: async () => ({ renewalEligible: true }),
      signatureVerifier: async () => ({ verified: true }),
      appRunning: async () => true,
      quitApp: async () => {
        quitCalled = true;
      },
    }),
    /app_must_be_closed_for_compatibility_renewal/,
  );
  assert.equal(quitCalled, false);
});

test("failed return smoke retries the original account and does not renew approval", async () => {
  const config = defaultConfig();
  config.desktop.approvedAppVersion = "old-app";
  config.desktop.approvedCodexVersion = "codex-stable";
  config.desktop.approvedRouterBuild = ROUTER_BUILD;
  const calls = [];
  let desktopAccountId = "account-2";
  await assert.rejects(
    renewCompatibilityForAppUpdate(config, {
      compatibilityChecker: async () => ({ renewalEligible: true }),
      signatureVerifier: async () => ({ verified: true }),
      appRunning: async () => false,
      desktopReader: async () => ({ accountId: desktopAccountId }),
      switcher: async (_config, target) => {
        calls.push(target);
        if (target === "account-2" && calls.length === 2) throw new Error("return_smoke_failed");
        desktopAccountId = target;
        return { switched: true, accountId: target };
      },
      smokeVerifier: async () => {
        throw new Error("must_not_verify");
      },
    }),
    /return_smoke_failed/,
  );
  assert.deepEqual(calls, ["account-1", "account-2", "account-2"]);
  assert.equal(config.desktop.approvedAppVersion, "old-app");
});

test("a post-commit smoke write failure still restores the original account", async () => {
  const config = defaultConfig();
  config.desktop.approvedAppVersion = "old-app";
  config.desktop.approvedCodexVersion = "codex-stable";
  config.desktop.approvedRouterBuild = ROUTER_BUILD;
  const calls = [];
  let desktopAccountId = "account-2";
  await assert.rejects(
    renewCompatibilityForAppUpdate(config, {
      compatibilityChecker: async () => ({ renewalEligible: true }),
      signatureVerifier: async () => ({ verified: true }),
      appRunning: async () => false,
      desktopReader: async () => ({ accountId: desktopAccountId }),
      switcher: async (_config, target) => {
        calls.push(target);
        desktopAccountId = target;
        if (calls.length === 1) throw new Error("smoke_evidence_write_failed");
        return { switched: true, accountId: target };
      },
      smokeVerifier: async () => {
        throw new Error("must_not_verify");
      },
    }),
    /smoke_evidence_write_failed/,
  );
  assert.deepEqual(calls, ["account-1", "account-2"]);
  assert.equal(desktopAccountId, "account-2");
  assert.equal(config.desktop.approvedAppVersion, "old-app");
});
