import test from "node:test";
import assert from "node:assert/strict";
import { defaultConfig, validateConfig } from "../src/config.mjs";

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
    ["gpt-5.5", "medium"],
  );
  assert.deepEqual(
    [jobs["cognitive-observatory"].model, jobs["cognitive-observatory"].reasoningEffort],
    ["gpt-5.5", "medium"],
  );
  assert.deepEqual([jobs.chatgpt.model, jobs.chatgpt.reasoningEffort], ["gpt-5.5", "high"]);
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
