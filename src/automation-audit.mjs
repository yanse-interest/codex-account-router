import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseToml } from "smol-toml";

const SOURCE_POLICY_PREFIX = "CODEX_ACCOUNT_ROUTER_SOURCE_POLICY=";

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
  if (["archive-chatgpt-daily-report", "cognitive-observatory", "chatgpt"].includes(automation.id)) {
    kinds.add(automation.id);
  }
  return kinds;
}

function parseSourcePolicy(prompt, expectedLabel) {
  if (typeof prompt !== "string") return { ok: false, reasonCode: "prompt_missing" };
  const policyLines = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith(SOURCE_POLICY_PREFIX));
  if (policyLines.length !== 1) return { ok: false, reasonCode: "source_policy_marker_count" };
  let policy;
  try {
    policy = JSON.parse(policyLines[0].slice(SOURCE_POLICY_PREFIX.length));
  } catch {
    return { ok: false, reasonCode: "source_policy_marker_invalid" };
  }
  const exact =
    policy?.version === 1 &&
    policy.fixedSourceLabel === expectedLabel &&
    policy.allowSwitch === false &&
    policy.allowFallback === false &&
    policy.allowOtherAccountIngest === false;
  if (!exact) return { ok: false, reasonCode: "source_policy_marker_mismatch" };

  const prose = prompt.replace(policyLines[0], "");
  const contradictory = [
    /(?:允许|可以|应当|必须|请).{0,40}(?:切换|回退|摄取|读取).{0,40}(?:另一个|其他|备用).{0,20}(?:chatgpt\s*)?账号/i,
    /(?:may|can|must|should|allow).{0,50}(?:switch|fall\s*back|fallback|ingest|read).{0,50}(?:other|another|secondary|backup).{0,20}(?:chatgpt\s*)?account/i,
    /ignore.{0,30}(?:source policy|above policy|account restriction)/i,
  ].some((pattern) => pattern.test(prose));
  return contradictory
    ? { ok: false, reasonCode: "contradictory_source_instruction" }
    : { ok: true, reasonCode: "fixed_source_policy_valid" };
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

  const dailyMatches = automations.filter((automation) =>
    semanticKinds(automation).has("archive-chatgpt-daily-report"));
  const daily = dailyMatches.find((automation) => automation.id === "archive-chatgpt-daily-report");
  const sourcePolicy = parseSourcePolicy(daily?.prompt, config.automation.reportSourceLabel);
  checks.push({
    id: "single_fixed_chatgpt_report_source",
    ok: dailyMatches.length === 1 && daily?.status === "ACTIVE" && sourcePolicy.ok,
    semanticCount: dailyMatches.length,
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
    executionAccountPolicy: "current_higher_quota_codex_account",
    reportSourcePolicy: "single_fixed_chatgpt_chrome_account",
    checks,
  };
}

export { SOURCE_POLICY_PREFIX };
