import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { auditExistingAutomations } from "../src/automation-audit.mjs";
import { defaultConfig } from "../src/config.mjs";

function executionMarker(config) {
  return `CODEX_ACCOUNT_ROUTER_EXECUTION_POLICY=${JSON.stringify({
    version: 1,
    fixedExecutionAccountId: config.automation.executionAccountId,
    allowAutomaticSwitch: false,
    allowFallback: false,
    manualSwitching: "explicit_user_only",
  })}`;
}

function sourceMarker(config) {
  return `CODEX_ACCOUNT_ROUTER_SOURCE_POLICY=${JSON.stringify({
    version: 2,
    fixedSourceAccountId: config.automation.reportSourceAccountId,
    fixedSourceLabel: config.automation.reportSourceLabel,
    allowSwitch: false,
    allowFallback: false,
    allowOtherAccountIngest: false,
  })}`;
}

function validPrompt(config, id) {
  return id === "archive-chatgpt-daily-report"
    ? `归档 ChatGPT 日报并沉淀 chatgpt-daily-report。\n${executionMarker(config)}\n${sourceMarker(config)}`
    : `常规任务\n${executionMarker(config)}`;
}

function toml({ id, name, prompt, rrule, model, effort, cwds }) {
  return [
    `id = ${JSON.stringify(id)}`,
    'kind = "cron"',
    `name = ${JSON.stringify(name)}`,
    `prompt = ${JSON.stringify(prompt)}`,
    'status = "ACTIVE"',
    `rrule = ${JSON.stringify(rrule)}`,
    `model = ${JSON.stringify(model)}`,
    `reasoning_effort = ${JSON.stringify(effort)}`,
    'execution_environment = "local"',
    `cwds = ${JSON.stringify(cwds)}`,
  ].join("\n");
}

test("audits one fixed-source daily task without creating a second scheduler", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-automation-audit-"));
  const config = defaultConfig();
  config.automation.sourceDirectory = root;
  try {
    for (const [id, job] of Object.entries(config.automation.jobs)) {
      await fs.mkdir(path.join(root, id), { recursive: true });
      await fs.writeFile(
        path.join(root, id, "automation.toml"),
        toml({
          id,
          name: id === "archive-chatgpt-daily-report" ? "归档 ChatGPT 日报" : id,
          prompt: validPrompt(config, id),
          rrule: job.rrule,
          model: job.model,
          effort: job.reasoningEffort,
          cwds: job.cwds,
        }),
      );
    }
    const result = await auditExistingAutomations(config);
    assert.equal(result.ok, true);
    assert.equal(result.mode, "existing_codex_automations_only");
    assert.equal(result.checks.at(-1).semanticCount, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("detects semantically duplicate jobs even with a different id and name", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-automation-duplicate-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = defaultConfig();
  config.automation.sourceDirectory = root;
  for (const [id, job] of Object.entries(config.automation.jobs)) {
    await fs.mkdir(path.join(root, id), { recursive: true });
    await fs.writeFile(path.join(root, id, "automation.toml"), toml({
      id, name: id, prompt: validPrompt(config, id), rrule: job.rrule, model: job.model,
      effort: job.reasoningEffort, cwds: job.cwds,
    }));
  }
  const duplicate = "shadow-daily";
  const daily = config.automation.jobs["archive-chatgpt-daily-report"];
  await fs.mkdir(path.join(root, duplicate));
  await fs.writeFile(path.join(root, duplicate, "automation.toml"), toml({
    id: duplicate,
    name: "备用 ChatGPT 日报归档",
    prompt: "archive ChatGPT daily report",
    rrule: daily.rrule,
    model: daily.model,
    effort: daily.reasoningEffort,
    cwds: daily.cwds,
  }));
  const result = await auditExistingAutomations(config);
  assert.equal(result.ok, false);
  assert.equal(result.checks.find((check) => check.id === "archive-chatgpt-daily-report").semanticCount, 2);
});

test("rejects contradictory prose even when the structured source marker is present", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-automation-policy-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = defaultConfig();
  config.automation.sourceDirectory = root;
  for (const [id, job] of Object.entries(config.automation.jobs)) {
    await fs.mkdir(path.join(root, id), { recursive: true });
    const prompt = id === "archive-chatgpt-daily-report"
      ? `${validPrompt(config, id)}\n必要时可以回退读取另一个 ChatGPT 账号。`
      : validPrompt(config, id);
    await fs.writeFile(path.join(root, id, "automation.toml"), toml({
      id, name: id, prompt, rrule: job.rrule, model: job.model,
      effort: job.reasoningEffort, cwds: job.cwds,
    }));
  }
  const result = await auditExistingAutomations(config);
  const source = result.checks.find((check) => check.id === "single_fixed_chatgpt_report_source");
  assert.equal(source.ok, false);
  assert.equal(source.reasonCode, "contradictory_source_instruction");
  assert.match(result.scope.guarantee, /not a system-global/);
});

test("rejects account-2 automatic execution or fallback markers", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-account-2-policy-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = defaultConfig();
  config.automation.sourceDirectory = root;
  for (const [id, job] of Object.entries(config.automation.jobs)) {
    await fs.mkdir(path.join(root, id), { recursive: true });
    const prompt = id === "cognitive-observatory"
      ? `常规任务\n${executionMarker(config).replace("account-1", "account-2")}`
      : validPrompt(config, id);
    await fs.writeFile(path.join(root, id, "automation.toml"), toml({
      id, name: id, prompt, rrule: job.rrule, model: job.model,
      effort: job.reasoningEffort, cwds: job.cwds,
    }));
  }
  const result = await auditExistingAutomations(config);
  const execution = result.checks.find((check) => check.id === "all_jobs_fixed_execution_account");
  assert.equal(result.ok, false);
  assert.equal(execution.ok, false);
  assert.deepEqual(execution.reasonCodes, ["cognitive-observatory:execution_policy_marker_mismatch"]);
  assert.equal(result.executionAccountPolicy, "fixed_account-1_normal_automations");
  assert.equal(result.autoSwitchPolicy, "off");
  assert.equal(result.account2Policy, "manual_explicit_switch_only");
});

test("allows an explicit manual-switch availability notice without mistaking it for source fallback", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-manual-only-policy-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = defaultConfig();
  config.automation.sourceDirectory = root;
  for (const [id, job] of Object.entries(config.automation.jobs)) {
    await fs.mkdir(path.join(root, id), { recursive: true });
    const prompt = id === "archive-chatgpt-daily-report"
      ? `${validPrompt(config, id)}\n账号 2 的人工切换仍然可用；这不是自动化切换、回退或来源切换。`
      : validPrompt(config, id);
    await fs.writeFile(path.join(root, id, "automation.toml"), toml({
      id, name: id, prompt, rrule: job.rrule, model: job.model,
      effort: job.reasoningEffort, cwds: job.cwds,
    }));
  }
  const result = await auditExistingAutomations(config);
  assert.equal(result.ok, true);
  assert.equal(result.checks.find((check) => check.id === "single_fixed_chatgpt_report_source").ok, true);
});

test("allows Chinese fail-closed guardrails while rejecting affirmative fallback elsewhere", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-negated-guardrail-policy-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = defaultConfig();
  config.automation.sourceDirectory = root;
  for (const [id, job] of Object.entries(config.automation.jobs)) {
    await fs.mkdir(path.join(root, id), { recursive: true });
    const prompt = `${validPrompt(config, id)}\n无法确认时必须停止；不得切换、回退到账号 2。` +
      (id === "archive-chatgpt-daily-report" ? "\n不得切换、回退或读取另一个 ChatGPT 账号。" : "");
    await fs.writeFile(path.join(root, id, "automation.toml"), toml({
      id, name: id, prompt, rrule: job.rrule, model: job.model,
      effort: job.reasoningEffort, cwds: job.cwds,
    }));
  }
  const result = await auditExistingAutomations(config);
  assert.equal(result.ok, true);
  assert.equal(result.checks.find((check) => check.id === "all_jobs_fixed_execution_account").ok, true);
  assert.equal(result.checks.find((check) => check.id === "single_fixed_chatgpt_report_source").ok, true);
});

test("does not treat a negated guardrail mention as a duplicate daily scheduler", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-automation-false-positive-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = defaultConfig();
  config.automation.sourceDirectory = root;
  for (const [id, job] of Object.entries(config.automation.jobs)) {
    await fs.mkdir(path.join(root, id), { recursive: true });
    await fs.writeFile(path.join(root, id, "automation.toml"), toml({
      id,
      name: id,
      prompt: validPrompt(config, id),
      rrule: job.rrule,
      model: job.model,
      effort: job.reasoningEffort,
      cwds: job.cwds,
    }));
  }
  const guard = "guardrail-check";
  const daily = config.automation.jobs["archive-chatgpt-daily-report"];
  await fs.mkdir(path.join(root, guard));
  await fs.writeFile(path.join(root, guard, "automation.toml"), toml({
    id: guard,
    name: "Guardrail checker",
    prompt: "Do not archive ChatGPT daily report; verify that no second scheduler exists.",
    rrule: daily.rrule,
    model: daily.model,
    effort: daily.reasoningEffort,
    cwds: daily.cwds,
  }));
  const result = await auditExistingAutomations(config);
  assert.equal(result.ok, false);
  assert.equal(result.checks.find((check) => check.id === "archive-chatgpt-daily-report").semanticCount, 1);
  const configured = result.checks.find((check) => check.id === "all_configured_automations_fixed_execution_account");
  assert.equal(configured.ok, false);
  assert.deepEqual(configured.reasonCodes, ["guardrail-check:execution_policy_marker_count"]);
});

test("does not classify weekly or monthly source references as duplicate schedulers", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-automation-cross-reference-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = defaultConfig();
  config.automation.sourceDirectory = root;
  const prompts = {
    "archive-chatgpt-daily-report": validPrompt(config, "archive-chatgpt-daily-report"),
    "cognitive-observatory": `Cognitive Observatory 周报读取 ChatGPT 日报作为证据。\n${executionMarker(config)}`,
    chatgpt: `ChatGPT 月度校准汇总日报和 Cognitive Observatory Weekly Review。\n${executionMarker(config)}`,
    codex: `Codex 月度线程归档。\n${executionMarker(config)}`,
  };
  for (const [id, job] of Object.entries(config.automation.jobs)) {
    await fs.mkdir(path.join(root, id), { recursive: true });
    await fs.writeFile(path.join(root, id, "automation.toml"), toml({
      id,
      name: id,
      prompt: prompts[id],
      rrule: job.rrule,
      model: job.model,
      effort: job.reasoningEffort,
      cwds: job.cwds,
    }));
  }
  const result = await auditExistingAutomations(config);
  assert.equal(result.ok, true);
  for (const id of Object.keys(config.automation.jobs)) {
    assert.equal(result.checks.find((check) => check.id === id).semanticCount, 1);
  }
});
