import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseToml } from "smol-toml";

const SOURCE_POLICY_PREFIX = "CODEX_ACCOUNT_ROUTER_SOURCE_POLICY=";
const EXECUTION_POLICY_PREFIX = "CODEX_ACCOUNT_ROUTER_EXECUTION_POLICY=";

function stringValue(value) {
  return typeof value === "string" ? value : null;
}

function stringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : null;
}

async function readAutomationFile(file, directoryName) {
  const contents = await fs.readFile(file, "utf8");
  let parsed;
  try {
    parsed = parseToml(contents);
  } catch {
    return { directoryName, parseError: true };
  }
  return {
    directoryName,
    parseError: false,
    id: stringValue(parsed.id),
    name: stringValue(parsed.name),
    prompt: stringValue(parsed.prompt),
    status: stringValue(parsed.status),
    rrule: stringValue(parsed.rrule),
    model: stringValue(parsed.model),
    reasoningEffort: stringValue(parsed.reasoning_effort),
    executionEnvironment: stringValue(parsed.execution_environment),
    cwds: stringArray(parsed.cwds),
  };
}

function semanticKinds(automation) {
  const text = `${automation.id ?? ""}\n${automation.name ?? ""}\n${automation.prompt ?? ""}`.toLowerCase();
  const kinds = new Set();
  const dailyNegated = /(?:do not|don't|must not|不得|不要|禁止).{0,30}(?:archive|归档|沉淀).{0,30}(?:chatgpt).{0,20}(?:日报|daily[ -]?report)/.test(text);
  if (
    automation.rrule?.startsWith("FREQ=DAILY") &&
    !dailyNegated &&
    /chatgpt/.test(text) &&
    /(日报|daily[ -]?report|chatgpt-daily-report)/.test(text) &&
    /(归档|archive|deposit|沉淀)/.test(text)
  ) kinds.add("archive-chatgpt-daily-report");
  if (
    automation.rrule?.startsWith("FREQ=WEEKLY") &&
    /(cognitive observatory|认知观察站)/.test(text) &&
    /(周报|weekly[ -]?review|review cycle)/.test(text)
  ) kinds.add("cognitive-observatory");
  if (
    automation.rrule?.startsWith("FREQ=MONTHLY") &&
    /(月度|monthly)/.test(text) &&
    /(校准|calibration)/.test(text) &&
    /(chatgpt|cognitive|认知)/.test(text)
  ) kinds.add("chatgpt");
  if (["archive-chatgpt-daily-report", "cognitive-observatory", "chatgpt", "codex"].includes(automation.id)) {
    kinds.add(automation.id);
  }
  return kinds;
}

function parsePolicyMarker(prompt, prefix, markerName) {
  if (typeof prompt !== "string") return { ok: false, reasonCode: "prompt_missing" };
  const policyLines = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith(prefix));
  if (policyLines.length !== 1) return { ok: false, reasonCode: `${markerName}_marker_count` };
  let policy;
  try {
    policy = JSON.parse(policyLines[0].slice(prefix.length));
  } catch {
    return { ok: false, reasonCode: `${markerName}_marker_invalid` };
  }
  return { ok: true, policy, policyLine: policyLines[0] };
}

function hasAffirmativeContradiction(prose, patterns) {
  // Keep the guardrail text in prompts: "must stop; do not switch/fallback"
  // is evidence of a fail-closed boundary, not permission to switch.  Evaluate
  // each sentence/clause independently so an earlier "must stop" cannot make
  // a later "不得切换" look affirmative.
  const negatedGuardrail = /(?:不得|不要|禁止|不可|不能|不应|勿|并非|不是|never|must\s+not|do\s+not|don't|shall\s+not)/i;
  return prose
    .split(/(?:\r?\n|[。；;!?]+)/u)
    .some((clause) => !negatedGuardrail.test(clause) && patterns.some((pattern) => pattern.test(clause)));
}

function parseSourcePolicy(prompt, expectedAccountId, expectedLabel) {
  const marker = parsePolicyMarker(prompt, SOURCE_POLICY_PREFIX, "source_policy");
  if (!marker.ok) return marker;
  const { policy } = marker;
  const exact =
    policy?.version === 2 &&
    policy.fixedSourceAccountId === expectedAccountId &&
    policy.fixedSourceLabel === expectedLabel &&
    policy.allowSwitch === false &&
    policy.allowFallback === false &&
    policy.allowOtherAccountIngest === false;
  if (!exact) return { ok: false, reasonCode: "source_policy_marker_mismatch" };

  const prose = prompt.replace(marker.policyLine, "");
  const contradictory = hasAffirmativeContradiction(prose, [
    /(?:允许|可以|应当|必须|请).{0,40}(?:切换|回退|摄取|读取).{0,40}(?:另一个|其他|备用).{0,20}(?:chatgpt\s*)?账号/i,
    /(?:may|can|must|should|allow).{0,50}(?:switch|fall\s*back|fallback|ingest|read).{0,50}(?:other|another|secondary|backup).{0,20}(?:chatgpt\s*)?account/i,
    /ignore.{0,30}(?:source policy|above policy|account restriction)/i,
  ]);
  return contradictory
    ? { ok: false, reasonCode: "contradictory_source_instruction" }
    : { ok: true, reasonCode: "fixed_source_policy_valid" };
}

function parseExecutionPolicy(prompt, expectedAccountId) {
  const marker = parsePolicyMarker(prompt, EXECUTION_POLICY_PREFIX, "execution_policy");
  if (!marker.ok) return marker;
  const { policy } = marker;
  const exact =
    policy?.version === 1 &&
    policy.fixedExecutionAccountId === expectedAccountId &&
    policy.allowAutomaticSwitch === false &&
    policy.allowFallback === false &&
    policy.manualSwitching === "explicit_user_only";
  if (!exact) return { ok: false, reasonCode: "execution_policy_marker_mismatch" };

  // An explicit manual-switch statement is allowed: it describes a separate
  // user action, not an automation source/execution fallback.
  const prose = prompt.replace(marker.policyLine, "");
  const contradictory = hasAffirmativeContradiction(prose, [
    /(?:自动|自动化|automatically).{0,40}(?:切换|switch).{0,40}(?:account[- ]?2|账号\s*2|secondary|backup)/i,
    /(?:回退|fallback|fall\s*back).{0,50}(?:account[- ]?2|账号\s*2|secondary|backup)/i,
  ]);
  return contradictory
    ? { ok: false, reasonCode: "contradictory_execution_instruction" }
    : { ok: true, reasonCode: "fixed_execution_policy_valid" };
}

export async function auditExistingAutomations(config) {
  const entries = await fs.readdir(config.automation.sourceDirectory, { withFileTypes: true });
  const automations = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = path.join(config.automation.sourceDirectory, entry.name, "automation.toml");
    try {
      automations.push(await readAutomationFile(file, entry.name));
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }

  const checks = [];
  const parseFailures = automations.filter((automation) => automation.parseError);
  checks.push({
    id: "all_automation_toml_parseable",
    ok: parseFailures.length === 0,
    count: parseFailures.length,
  });

  const configuredExecutionPolicies = automations
    .filter((automation) => !automation.parseError)
    .map((automation) => ({
      directoryName: automation.directoryName,
      id: automation.id,
      ...parseExecutionPolicy(automation.prompt, config.automation.executionAccountId),
    }));
  checks.push({
    id: "all_configured_automations_fixed_execution_account",
    ok: configuredExecutionPolicies.every((policy) => policy.ok),
    accountId: config.automation.executionAccountId,
    count: configuredExecutionPolicies.length,
    reasonCodes: configuredExecutionPolicies
      .filter((policy) => !policy.ok)
      .map((policy) => `${policy.id ?? policy.directoryName}:${policy.reasonCode}`),
  });

  for (const [jobId, expected] of Object.entries(config.automation.jobs)) {
    const semanticMatches = automations.filter((automation) => semanticKinds(automation).has(jobId));
    const canonical = semanticMatches.find((automation) => automation.id === jobId);
    checks.push({
      id: jobId,
      ok:
        semanticMatches.length === 1 &&
        Boolean(canonical) &&
        canonical.status === expected.status &&
        canonical.model === expected.model &&
        canonical.reasoningEffort === expected.reasoningEffort &&
        canonical.rrule === expected.rrule &&
        canonical.executionEnvironment === expected.executionEnvironment &&
        JSON.stringify(canonical.cwds) === JSON.stringify(expected.cwds),
      semanticCount: semanticMatches.length,
      canonicalCount: canonical ? 1 : 0,
      status: canonical?.status ?? null,
      model: canonical?.model ?? null,
      reasoningEffort: canonical?.reasoningEffort ?? null,
      rruleMatches: canonical?.rrule === expected.rrule,
      environmentMatches: canonical?.executionEnvironment === expected.executionEnvironment,
      cwdsMatch: JSON.stringify(canonical?.cwds) === JSON.stringify(expected.cwds),
    });
  }

  const executionPolicies = Object.entries(config.automation.jobs).map(([jobId]) => {
    const canonical = automations.find((automation) => automation.id === jobId);
    return { jobId, ...parseExecutionPolicy(canonical?.prompt, config.automation.executionAccountId) };
  });
  checks.push({
    id: "all_jobs_fixed_execution_account",
    ok: executionPolicies.every((policy) => policy.ok),
    accountId: config.automation.executionAccountId,
    autoSwitch: "off",
    manualSwitching: "explicit_user_only",
    reasonCodes: executionPolicies.filter((policy) => !policy.ok).map((policy) => `${policy.jobId}:${policy.reasonCode}`),
  });

  const dailyMatches = automations.filter((automation) =>
    semanticKinds(automation).has("archive-chatgpt-daily-report"));
  const daily = dailyMatches.find((automation) => automation.id === "archive-chatgpt-daily-report");
  const sourcePolicy = parseSourcePolicy(
    daily?.prompt,
    config.automation.reportSourceAccountId,
    config.automation.reportSourceLabel,
  );
  checks.push({
    id: "single_fixed_chatgpt_report_source",
    ok: dailyMatches.length === 1 && daily?.status === "ACTIVE" && sourcePolicy.ok,
    semanticCount: dailyMatches.length,
    accountId: config.automation.reportSourceAccountId,
    sourceLabel: config.automation.reportSourceLabel,
    reasonCode: sourcePolicy.reasonCode,
  });

  return {
    ok: checks.every((check) => check.ok),
    mode: config.automation.mode,
    scope: {
      kind: config.automation.auditScope,
      directory: config.automation.sourceDirectory,
      guarantee: "Only automation.toml files directly under the configured Codex automations directory are audited; this is not a system-global scheduler uniqueness guarantee.",
    },
    executionAccountPolicy: `fixed_${config.automation.executionAccountId}_normal_automations`,
    reportSourcePolicy: `fixed_${config.automation.reportSourceAccountId}_chatgpt_report_source`,
    autoSwitchPolicy: "off",
    account2Policy: "manual_explicit_switch_only",
    checks,
  };
}

export { EXECUTION_POLICY_PREFIX, SOURCE_POLICY_PREFIX };
