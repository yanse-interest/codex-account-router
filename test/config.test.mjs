import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defaultConfig, initializeRuntime, loadRuntime, validateConfig } from "../src/config.mjs";

test("default config allows only the current logged-in account while fixing report source to account-1", () => {
  const config = validateConfig(defaultConfig());
  assert.equal(config.accounts.length, 2);
  assert.equal(config.accounts.filter((item) => item.reportAccount).length, 1);
  assert.equal(config.warningThresholdPercent, 2);
  assert.equal(config.pollIntervalSeconds, 600);
  assert.equal(config.staleAfterSeconds, 900);
  assert.equal(config.desktop.autoSwitchWhenSafe, false);
  assert.deepEqual(config.automation.allowedExecutionAccountIds, ["account-1", "account-2"]);
  assert.equal(config.automation.requireCurrentAccountLoggedIn, true);
  assert.equal(config.automation.executionAccountId, undefined);
  assert.equal(config.automation.reportSourceAccountId, "account-1");
  assert.equal(config.automation.manualAccountSwitchOnly, true);
  assert.equal(config.automation.workspaceRoot, path.resolve(os.homedir(), "Documents/codex"));
});

test("config rejects primary-secondary duplication and report ambiguity", () => {
  const config = defaultConfig();
  config.accounts[1].id = config.accounts[0].id;
  assert.throws(() => validateConfig(config));

  const second = defaultConfig();
  second.accounts[1].reportAccount = true;
  assert.throws(() => validateConfig(second));
});

test("existing Codex automations retain fixed model policy", () => {
  const jobs = defaultConfig().automation.jobs;
  assert.equal(defaultConfig().automation.mode, "existing_codex_automations_only");
  assert.deepEqual(
    [jobs["archive-chatgpt-daily-report"].model, jobs["archive-chatgpt-daily-report"].reasoningEffort],
    ["gpt-5.6-terra", "medium"],
  );
  assert.deepEqual(
    [jobs["archive-codex-daily-report"].model, jobs["archive-codex-daily-report"].reasoningEffort],
    ["gpt-5.6-terra", "medium"],
  );
  assert.deepEqual(
    [jobs["cognitive-observatory"].model, jobs["cognitive-observatory"].reasoningEffort],
    ["gpt-5.6-terra", "medium"],
  );
  assert.deepEqual([jobs.chatgpt.model, jobs.chatgpt.reasoningEffort], ["gpt-5.6-sol", "high"]);
  assert.deepEqual([jobs.codex.model, jobs.codex.reasoningEffort], ["gpt-5.6-terra", "medium"]);
  assert.equal(jobs.codex.executionEnvironment, "local");
  assert.equal(jobs.codex.rrule, "DTSTART;TZID=Asia/Shanghai:20260801T000100\nRRULE:FREQ=MONTHLY;BYMONTHDAY=1;BYHOUR=0;BYMINUTE=1");
  assert.deepEqual(jobs.codex.cwds, [defaultConfig().automation.workspaceRoot]);
});

test("config migration updates only the local automation audit policy mirror", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-automation-policy-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runtime = path.join(root, "runtime");
  const config = defaultConfig();
  config.version = 3;
  config.routerBuild = "0.7.2+20260723.reauth-diagnostics.1";
  config.ambientCodexHome = path.join(root, "ambient");
  config.accounts[0].home = path.join(root, "account-1");
  config.accounts[1].home = path.join(root, "account-2");
  config.automation.jobs["archive-chatgpt-daily-report"].model = "gpt-5.5";
  config.automation.jobs["cognitive-observatory"].model = "gpt-5.5";
  config.automation.jobs.chatgpt.model = "gpt-5.5";
  delete config.automation.jobs["archive-codex-daily-report"];
  delete config.automation.jobs.codex;
  delete config.automation.workspaceRoot;
  const projectConfig = path.join(root, "project-config.json");
  await fs.writeFile(projectConfig, JSON.stringify(config));

  const env = { ...process.env, CAR_RUNTIME_DIR: runtime };
  await initializeRuntime({ env, projectConfig });
  const migrated = (await loadRuntime(env)).config;
  assert.deepEqual(
    Object.fromEntries(Object.entries(migrated.automation.jobs).map(([id, job]) => [id, job.model])),
    {
      "archive-chatgpt-daily-report": "gpt-5.6-terra",
      "archive-codex-daily-report": "gpt-5.6-terra",
      "cognitive-observatory": "gpt-5.6-terra",
      chatgpt: "gpt-5.6-sol",
      codex: "gpt-5.6-terra",
    },
  );
  assert.equal(migrated.automation.jobs["archive-chatgpt-daily-report"].rrule, "FREQ=DAILY;BYHOUR=7;BYMINUTE=5");
});

test("config rejects truthy strings and invalid nested ranges", () => {
  for (const mutate of [
    (config) => { config.desktop.autoSwitchWhenSafe = "false"; },
    (config) => { config.desktop.autoSwitchWhenSafe = true; },
    (config) => { config.paused = "false"; },
    (config) => { config.pollIntervalSeconds = 1; },
    (config) => { config.staleAfterSeconds = 30.5; },
    (config) => { config.accounts[0].reportAccount = "true"; },
    (config) => { config.automation.jobs.chatgpt.cwds = "not-an-array"; },
    (config) => { config.automation.jobs.chatgpt.executionEnvironment = "cloud"; },
    (config) => { config.automation.jobs.codex.cwds = ["~/Documents/Codex Memory"]; },
    (config) => { config.automation.allowedExecutionAccountIds = ["account-1"]; },
    (config) => { config.automation.allowedExecutionAccountIds = ["account-1", "account-2", "account-3"]; },
    (config) => { config.automation.requireCurrentAccountLoggedIn = false; },
  ]) {
    const config = defaultConfig();
    mutate(config);
    assert.throws(() => validateConfig(config));
  }
});

test("config migration replaces the legacy higher-quota policy with current logged-in allowlist", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-fixed-account-migration-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runtime = path.join(root, "runtime");
  const config = defaultConfig();
  config.version = 4;
  config.routerBuild = "0.7.4+20260802.automation-policy.1";
  config.automation.executionAccountPolicy = "current_higher_quota_codex_account";
  delete config.automation.executionAccountId;
  delete config.automation.reportSourceAccountId;
  delete config.automation.manualAccountSwitchOnly;
  delete config.automation.workspaceRoot;
  delete config.automation.jobs["archive-codex-daily-report"];
  delete config.automation.jobs.codex;
  config.accounts[0].reportAccount = false;
  config.accounts[1].reportAccount = true;
  config.ambientCodexHome = path.join(root, "ambient");
  config.accounts[0].home = path.join(root, "account-1");
  config.accounts[1].home = path.join(root, "account-2");
  const projectConfig = path.join(root, "project-config.json");
  await fs.writeFile(projectConfig, JSON.stringify(config));

  const env = { ...process.env, CAR_RUNTIME_DIR: runtime };
  await initializeRuntime({ env, projectConfig });
  const migrated = (await loadRuntime(env)).config;
  assert.equal(migrated.version, 7);
  assert.deepEqual(migrated.automation.allowedExecutionAccountIds, ["account-1", "account-2"]);
  assert.equal(migrated.automation.requireCurrentAccountLoggedIn, true);
  assert.equal(migrated.automation.executionAccountId, undefined);
  assert.equal(migrated.automation.reportSourceAccountId, "account-1");
  assert.equal(migrated.automation.manualAccountSwitchOnly, true);
  assert.equal(migrated.automation.executionAccountPolicy, undefined);
  assert.equal(migrated.accounts[0].reportAccount, true);
  assert.equal(migrated.accounts[1].reportAccount, false);
  assert.deepEqual([migrated.automation.jobs.codex.model, migrated.automation.jobs.codex.reasoningEffort], ["gpt-5.6-terra", "medium"]);
  assert.deepEqual(
    [
      migrated.automation.jobs["archive-codex-daily-report"].model,
      migrated.automation.jobs["archive-codex-daily-report"].reasoningEffort,
    ],
    ["gpt-5.6-terra", "medium"],
  );
});

test("same-build v6 policy migration preserves approval and compatibility smoke", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-same-build-policy-migration-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runtime = path.join(root, "runtime");
  const config = defaultConfig();
  config.version = 6;
  config.automation.executionAccountId = "account-1";
  delete config.automation.allowedExecutionAccountIds;
  delete config.automation.requireCurrentAccountLoggedIn;
  delete config.automation.jobs["archive-codex-daily-report"];
  config.desktop.approvedAppVersion = "current-app";
  config.desktop.approvedCodexVersion = "current-codex";
  config.desktop.approvedRouterBuild = config.routerBuild;
  config.ambientCodexHome = path.join(root, "ambient");
  config.accounts[0].home = path.join(root, "account-1");
  config.accounts[1].home = path.join(root, "account-2");
  const projectConfig = path.join(root, "project-config.json");
  await fs.mkdir(runtime, { recursive: true });
  await fs.writeFile(projectConfig, JSON.stringify(config));
  const smoke = { version: 1, routerBuild: config.routerBuild, directions: { preserved: true } };
  await fs.writeFile(path.join(runtime, "compatibility-smoke.json"), JSON.stringify(smoke));

  const env = { ...process.env, CAR_RUNTIME_DIR: runtime };
  await initializeRuntime({ env, projectConfig });
  const migrated = (await loadRuntime(env)).config;
  assert.equal(migrated.version, 7);
  assert.equal(migrated.desktop.approvedAppVersion, "current-app");
  assert.equal(migrated.desktop.approvedCodexVersion, "current-codex");
  assert.equal(migrated.desktop.approvedRouterBuild, config.routerBuild);
  assert.deepEqual(
    JSON.parse(await fs.readFile(path.join(runtime, "compatibility-smoke.json"), "utf8")),
    smoke,
  );
});
