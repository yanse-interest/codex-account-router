import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defaultConfig, initializeRuntime, loadRuntime, validateConfig } from "../src/config.mjs";

test("default config has two equal routing accounts and one report role", () => {
  const config = validateConfig(defaultConfig());
  assert.equal(config.accounts.length, 2);
  assert.equal(config.accounts.filter((item) => item.reportAccount).length, 1);
  assert.equal(config.warningThresholdPercent, 2);
  assert.equal(config.desktop.autoSwitchWhenSafe, false);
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
    [jobs["cognitive-observatory"].model, jobs["cognitive-observatory"].reasoningEffort],
    ["gpt-5.6-terra", "medium"],
  );
  assert.deepEqual([jobs.chatgpt.model, jobs.chatgpt.reasoningEffort], ["gpt-5.6-sol", "high"]);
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
  const projectConfig = path.join(root, "project-config.json");
  await fs.writeFile(projectConfig, JSON.stringify(config));

  const env = { ...process.env, CAR_RUNTIME_DIR: runtime };
  await initializeRuntime({ env, projectConfig });
  const migrated = (await loadRuntime(env)).config;
  assert.deepEqual(
    Object.fromEntries(Object.entries(migrated.automation.jobs).map(([id, job]) => [id, job.model])),
    {
      "archive-chatgpt-daily-report": "gpt-5.6-terra",
      "cognitive-observatory": "gpt-5.6-terra",
      chatgpt: "gpt-5.6-sol",
    },
  );
  assert.equal(migrated.automation.jobs["archive-chatgpt-daily-report"].rrule, "FREQ=DAILY;BYHOUR=7;BYMINUTE=5");
});

test("config rejects truthy strings and invalid nested ranges", () => {
  for (const mutate of [
    (config) => { config.desktop.autoSwitchWhenSafe = "false"; },
    (config) => { config.paused = "false"; },
    (config) => { config.pollIntervalSeconds = 1; },
    (config) => { config.staleAfterSeconds = 30.5; },
    (config) => { config.accounts[0].reportAccount = "true"; },
    (config) => { config.automation.jobs.chatgpt.cwds = "not-an-array"; },
    (config) => { config.automation.jobs.chatgpt.executionEnvironment = "cloud"; },
  ]) {
    const config = defaultConfig();
    mutate(config);
    assert.throws(() => validateConfig(config));
  }
});
