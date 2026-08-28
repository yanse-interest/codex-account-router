import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  COMPATIBILITY_RENEWAL_PREDECESSOR_BUILDS,
  CONFIG_VERSION,
  ROUTER_BUILD,
} from "./build.mjs";
import { ensureDirectory, readJson, writeJsonAtomic } from "./io.mjs";
import { withProcessLock } from "./lock.mjs";
import { defaultChatGPTApp, defaultCodexBinary, expandHome, runtimePaths } from "./paths.mjs";

const FIXED_AUTOMATION_POLICIES = {
  "archive-chatgpt-daily-report": {
    model: "gpt-5.6-terra",
    effort: "medium",
    rrule: "FREQ=DAILY;BYHOUR=7;BYMINUTE=5",
  },
  "archive-codex-daily-report": {
    model: "gpt-5.6-terra",
    effort: "medium",
    rrule: "FREQ=DAILY;BYHOUR=7;BYMINUTE=5",
  },
  "cognitive-observatory": {
    model: "gpt-5.6-terra",
    effort: "medium",
    rrule: "FREQ=WEEKLY;BYDAY=FR;BYHOUR=22;BYMINUTE=0",
  },
  chatgpt: {
    model: "gpt-5.6-sol",
    effort: "high",
    rrule: "FREQ=MONTHLY;BYMONTHDAY=1;BYHOUR=9;BYMINUTE=0",
  },
  codex: {
    model: "gpt-5.6-terra",
    effort: "medium",
    rrule: "DTSTART;TZID=Asia/Shanghai:20260801T000100\nRRULE:FREQ=MONTHLY;BYMONTHDAY=1;BYHOUR=0;BYMINUTE=1",
  },
};

const FIXED_REPORT_SOURCE_ACCOUNT_ID = "account-1";
const ALLOWED_AUTOMATION_ACCOUNT_IDS = Object.freeze(["account-1", "account-2"]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireBoolean(value, name) {
  if (typeof value !== "boolean") throw new Error(`${name} 必须是布尔值。`);
}

function requireString(value, name, { nullable = false } = {}) {
  if (nullable && value === null) return;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${name} 必须是非空字符串。`);
  }
}

function requireNumber(value, name, { min, max, integer = false }) {
  if (!Number.isFinite(value) || (integer && !Number.isInteger(value)) || value < min || value > max) {
    throw new Error(`${name} 必须是 ${min} 到 ${max} 范围内的${integer ? "整数" : "数字"}。`);
  }
}

function defaultJob(id, cwd) {
  const policy = FIXED_AUTOMATION_POLICIES[id];
  return {
    model: policy.model,
    reasoningEffort: policy.effort,
    status: "ACTIVE",
    rrule: policy.rrule,
    executionEnvironment: "local",
    cwds: [cwd],
  };
}

export function defaultConfig() {
  const home = os.homedir();
  const memory = path.resolve(expandHome(process.env.CAR_MEMORY_ROOT || "~/Documents/Codex Memory"));
  const workspaceRoot = path.resolve(expandHome(process.env.CAR_WORKSPACE_ROOT || "~/Documents/codex"));
  return {
    version: CONFIG_VERSION,
    routerBuild: ROUTER_BUILD,
    warningThresholdPercent: 2,
    // The launch agent is disabled by default. These values are a conservative
    // fallback only when a user explicitly starts the daemon.
    pollIntervalSeconds: 600,
    staleAfterSeconds: 900,
    paused: false,
    codexBinary: defaultCodexBinary(),
    ambientCodexHome: path.join(home, ".codex"),
    desktop: {
      appPath: defaultChatGPTApp(),
      bundleIdentifier: "com.openai.codex",
      expectedTeamIdentifier: "2DC432GLL2",
      autoSwitchWhenSafe: false,
      approvedAppVersion: null,
      approvedCodexVersion: null,
      approvedRouterBuild: null,
    },
    accounts: [
      {
        id: "account-1",
        label: "账号 1",
        home: path.join(home, ".codex-accounts", "account-1"),
        reportAccount: true,
      },
      {
        id: "account-2",
        label: "账号 2",
        home: path.join(home, ".codex-accounts", "account-2"),
        reportAccount: false,
      },
    ],
    automation: {
      mode: "existing_codex_automations_only",
      auditScope: "configured_codex_automations_directory_only",
      allowedExecutionAccountIds: [...ALLOWED_AUTOMATION_ACCOUNT_IDS],
      requireCurrentAccountLoggedIn: true,
      reportSourceAccountId: FIXED_REPORT_SOURCE_ACCOUNT_ID,
      reportSourceLabel: "固定 ChatGPT 日报账号（账号 1）",
      manualAccountSwitchOnly: true,
      workspaceRoot,
      sourceDirectory: path.join(home, ".codex", "automations"),
      jobs: {
        "archive-chatgpt-daily-report": defaultJob("archive-chatgpt-daily-report", memory),
        "archive-codex-daily-report": defaultJob("archive-codex-daily-report", memory),
        "cognitive-observatory": defaultJob("cognitive-observatory", memory),
        chatgpt: defaultJob("chatgpt", memory),
        codex: defaultJob("codex", workspaceRoot),
      },
    },
  };
}

function migrateConfig(input) {
  if (!isPlainObject(input)) return input;
  const config = structuredClone(input);
  if (config.version === 1) {
    config.version = 2;
    config.desktop ??= {};
    config.desktop.approvedRouterBuild = null;
    config.automation ??= {};
    config.automation.auditScope = "configured_codex_automations_directory_only";
    for (const job of Object.values(config.automation.jobs ?? {})) {
      job.status ??= "ACTIVE";
      job.executionEnvironment ??= "local";
      if (!job.cwds && typeof job.cwd === "string") job.cwds = [job.cwd];
      delete job.cwd;
    }
  }
  if (config.version === 2) {
    config.version = 3;
    config.desktop ??= {};
    config.desktop.expectedTeamIdentifier = "2DC432GLL2";
  }
  if (config.version === 3) {
    config.version = 4;
    for (const [jobId, policy] of Object.entries(FIXED_AUTOMATION_POLICIES)) {
      const job = config.automation?.jobs?.[jobId];
      if (!isPlainObject(job)) continue;
      // This is only the router's local audit mirror. It does not create,
      // edit, or execute the corresponding Codex automation.
      job.model = policy.model;
      job.reasoningEffort = policy.effort;
    }
  }
  if (config.version === 4) {
    config.version = 5;
    config.automation ??= {};
    // v4 described normal automation execution as the current higher-quota
    // account. v5 deliberately makes account-1 the only automatic target.
    config.automation.executionAccountId = FIXED_REPORT_SOURCE_ACCOUNT_ID;
    config.automation.reportSourceAccountId = FIXED_REPORT_SOURCE_ACCOUNT_ID;
    config.automation.manualAccountSwitchOnly = true;
    delete config.automation.executionAccountPolicy;
    for (const account of config.accounts ?? []) {
      if (account?.id === "account-1") account.reportAccount = true;
      if (account?.id === "account-2") account.reportAccount = false;
    }
  }
  if (config.version === 5) {
    config.version = 6;
    config.automation ??= {};
    config.automation.workspaceRoot ??= path.resolve(expandHome(process.env.CAR_WORKSPACE_ROOT || "~/Documents/codex"));
    config.automation.jobs ??= {};
    if (!isPlainObject(config.automation.jobs.codex)) {
      config.automation.jobs.codex = defaultJob("codex", config.automation.workspaceRoot);
    }
  }
  if (config.version === 6) {
    config.version = CONFIG_VERSION;
    config.automation ??= {};
    config.automation.allowedExecutionAccountIds = [...ALLOWED_AUTOMATION_ACCOUNT_IDS];
    config.automation.requireCurrentAccountLoggedIn = true;
    delete config.automation.executionAccountId;
    config.automation.jobs ??= {};
    if (!isPlainObject(config.automation.jobs["archive-codex-daily-report"])) {
      const memoryCwd = config.automation.jobs["archive-chatgpt-daily-report"]?.cwds?.[0] ??
        path.resolve(expandHome(process.env.CAR_MEMORY_ROOT || "~/Documents/Codex Memory"));
      config.automation.jobs["archive-codex-daily-report"] =
        defaultJob("archive-codex-daily-report", memoryCwd);
    }
  }
  if (config.routerBuild !== ROUTER_BUILD) {
    const previousRouterBuild = config.routerBuild;
    const preserveRenewalProvenance =
      COMPATIBILITY_RENEWAL_PREDECESSOR_BUILDS.includes(previousRouterBuild) &&
      config.desktop?.approvedRouterBuild === previousRouterBuild &&
      typeof config.desktop?.approvedAppVersion === "string" &&
      config.desktop.approvedAppVersion.length > 0 &&
      typeof config.desktop?.approvedCodexVersion === "string" &&
      config.desktop.approvedCodexVersion.length > 0;
    config.routerBuild = ROUTER_BUILD;
    config.desktop ??= {};
    config.desktop.autoSwitchWhenSafe = false;
    if (!preserveRenewalProvenance) {
      config.desktop.approvedAppVersion = null;
      config.desktop.approvedCodexVersion = null;
      config.desktop.approvedRouterBuild = null;
    }
  }
  return config;
}

export function validateConfig(config) {
  if (!isPlainObject(config)) throw new Error("配置根必须是对象。");
  if (config.version !== CONFIG_VERSION) throw new Error("不支持的配置版本。");
  if (config.routerBuild !== ROUTER_BUILD) throw new Error("配置属于其他 router build，必须先安全迁移。");
  requireNumber(config.warningThresholdPercent, "warningThresholdPercent", { min: 0, max: 100 });
  requireNumber(config.pollIntervalSeconds, "pollIntervalSeconds", { min: 5, max: 86_400, integer: true });
  requireNumber(config.staleAfterSeconds, "staleAfterSeconds", { min: 5, max: 86_400, integer: true });
  if (config.staleAfterSeconds < config.pollIntervalSeconds) {
    throw new Error("staleAfterSeconds 不能小于 pollIntervalSeconds。");
  }
  requireBoolean(config.paused, "paused");
  requireString(config.codexBinary, "codexBinary");
  requireString(config.ambientCodexHome, "ambientCodexHome");
  if (!isPlainObject(config.desktop)) throw new Error("desktop 必须是对象。");
  requireString(config.desktop.appPath, "desktop.appPath");
  requireString(config.desktop.bundleIdentifier, "desktop.bundleIdentifier");
  requireString(config.desktop.expectedTeamIdentifier, "desktop.expectedTeamIdentifier");
  requireBoolean(config.desktop.autoSwitchWhenSafe, "desktop.autoSwitchWhenSafe");
  if (config.desktop.autoSwitchWhenSafe) {
    throw new Error("当前策略禁止自动切换账号。");
  }
  requireString(config.desktop.approvedAppVersion, "desktop.approvedAppVersion", { nullable: true });
  requireString(config.desktop.approvedCodexVersion, "desktop.approvedCodexVersion", { nullable: true });
  requireString(config.desktop.approvedRouterBuild, "desktop.approvedRouterBuild", { nullable: true });

  if (!Array.isArray(config.accounts) || config.accounts.length !== 2) {
    throw new Error("当前版本必须配置账号 1 和仅人工切换的账号 2。");
  }
  const ids = new Set();
  const homes = new Set();
  let reportCount = 0;
  for (const [index, account] of config.accounts.entries()) {
    if (!isPlainObject(account)) throw new Error(`accounts[${index}] 必须是对象。`);
    requireString(account.id, `accounts[${index}].id`);
    requireString(account.label, `accounts[${index}].label`);
    requireString(account.home, `accounts[${index}].home`);
    requireBoolean(account.reportAccount, `accounts[${index}].reportAccount`);
    account.home = path.resolve(expandHome(account.home));
    if (ids.has(account.id)) throw new Error("两个账号必须使用不同且非空的本地 ID。");
    if (homes.has(account.home)) throw new Error("两个账号必须使用不同的 CODEX_HOME。");
    ids.add(account.id);
    homes.add(account.home);
    if (account.reportAccount) reportCount += 1;
  }
  if (reportCount !== 1) throw new Error("必须且只能指定一个 reportAccount。");
  if (!ids.has(FIXED_REPORT_SOURCE_ACCOUNT_ID) || !ids.has("account-2")) {
    throw new Error("当前版本必须配置 account-1 和 account-2。");
  }
  if (!config.accounts.find((account) => account.id === FIXED_REPORT_SOURCE_ACCOUNT_ID)?.reportAccount) {
    throw new Error("account-1 必须是唯一的 ChatGPT 日报来源账号。");
  }

  config.ambientCodexHome = path.resolve(expandHome(config.ambientCodexHome));
  config.codexBinary = path.resolve(expandHome(config.codexBinary));
  config.desktop.appPath = path.resolve(expandHome(config.desktop.appPath));
  if (homes.has(config.ambientCodexHome)) throw new Error("ambientCodexHome 不能与账号槽位相同。");

  if (!isPlainObject(config.automation)) throw new Error("automation 必须是对象。");
  if (config.automation.mode !== "existing_codex_automations_only") {
    throw new Error("日报必须由现有 Codex 自动化唯一执行。");
  }
  if (config.automation.auditScope !== "configured_codex_automations_directory_only") {
    throw new Error("automation.auditScope 必须明确限制为配置的 Codex automations 目录。");
  }
  requireString(config.automation.reportSourceLabel, "automation.reportSourceLabel");
  if (
    !Array.isArray(config.automation.allowedExecutionAccountIds) ||
    JSON.stringify(config.automation.allowedExecutionAccountIds) !==
      JSON.stringify(ALLOWED_AUTOMATION_ACCOUNT_IDS)
  ) {
    throw new Error("所有正常自动化必须且只能允许当前已登录的 account-1 或 account-2 执行。");
  }
  requireBoolean(
    config.automation.requireCurrentAccountLoggedIn,
    "automation.requireCurrentAccountLoggedIn",
  );
  if (!config.automation.requireCurrentAccountLoggedIn) {
    throw new Error("自动化执行账号必须是当前已登录的允许账号。");
  }
  requireString(config.automation.reportSourceAccountId, "automation.reportSourceAccountId");
  requireBoolean(config.automation.manualAccountSwitchOnly, "automation.manualAccountSwitchOnly");
  requireString(config.automation.workspaceRoot, "automation.workspaceRoot");
  if (config.automation.reportSourceAccountId !== FIXED_REPORT_SOURCE_ACCOUNT_ID) {
    throw new Error("ChatGPT 日报来源必须固定为 account-1。");
  }
  if (!config.automation.manualAccountSwitchOnly) {
    throw new Error("账号切换必须由用户显式发起，自动化不得自行切换。");
  }
  config.automation.workspaceRoot = path.resolve(expandHome(config.automation.workspaceRoot));
  requireString(config.automation.sourceDirectory, "automation.sourceDirectory");
  config.automation.sourceDirectory = path.resolve(expandHome(config.automation.sourceDirectory));
  if (!isPlainObject(config.automation.jobs)) throw new Error("automation.jobs 必须是对象。");
  const configuredIds = Object.keys(config.automation.jobs).sort();
  const expectedIds = Object.keys(FIXED_AUTOMATION_POLICIES).sort();
  if (JSON.stringify(configuredIds) !== JSON.stringify(expectedIds)) {
    throw new Error("automation.jobs 必须且只能包含固定的日报、周报和月报。");
  }
  for (const [jobId, policy] of Object.entries(FIXED_AUTOMATION_POLICIES)) {
    const job = config.automation.jobs[jobId];
    if (!isPlainObject(job)) throw new Error(`自动化 ${jobId} 配置无效。`);
    if (job.model !== policy.model || job.reasoningEffort !== policy.effort) {
      throw new Error(`自动化 ${jobId} 的 model/reasoning 设置不符合固定策略。`);
    }
    if (job.status !== "ACTIVE" || job.rrule !== policy.rrule || job.executionEnvironment !== "local") {
      throw new Error(`自动化 ${jobId} 的 status/rrule/environment 不符合固定策略。`);
    }
    if (!Array.isArray(job.cwds) || job.cwds.length !== 1) {
      throw new Error(`自动化 ${jobId} 必须配置唯一 cwd。`);
    }
    requireString(job.cwds[0], `automation.jobs.${jobId}.cwds[0]`);
    job.cwds = [path.resolve(expandHome(job.cwds[0]))];
    if (jobId === "codex" && job.cwds[0] !== config.automation.workspaceRoot) {
      throw new Error("自动化 codex 必须使用唯一的 workspaceRoot cwd。");
    }
  }
  return config;
}

export async function initializeRuntime({ env = process.env, projectConfig } = {}) {
  const paths = runtimePaths(env);
  await ensureDirectory(paths.root);
  return withProcessLock(paths.operationLock, async () => {
    let input;
    let existingRuntimeConfig = true;
    try {
      input = await readJson(paths.config);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      existingRuntimeConfig = false;
      input = projectConfig ? JSON.parse(await fs.readFile(projectConfig, "utf8")) : defaultConfig();
    }
    const buildChanged = input?.routerBuild !== ROUTER_BUILD;
    const migrated = migrateConfig(input);
    const config = validateConfig(migrated);
    if (!existingRuntimeConfig || JSON.stringify(input) !== JSON.stringify(config)) {
      await writeJsonAtomic(paths.config, config);
    }
    if (buildChanged) {
      await fs.rm(paths.compatibilitySmoke, { force: true });
    }
    for (const account of config.accounts) await ensureDirectory(account.home);
    await ensureDirectory(config.ambientCodexHome);
    return { config, paths };
  });
}

export async function loadRuntime(env = process.env) {
  const paths = runtimePaths(env);
  const config = validateConfig(await readJson(paths.config));
  return { config, paths };
}

export async function mutateConfig(mutator, env = process.env) {
  const paths = runtimePaths(env);
  return withProcessLock(paths.operationLock, async () => {
    const config = validateConfig(await readJson(paths.config));
    const result = await mutator(config);
    validateConfig(config);
    await writeJsonAtomic(paths.config, config);
    return result ?? config;
  }, { waitMs: 30_000 });
}

export async function withOperationLock(operation, env = process.env, options = {}) {
  return withProcessLock(runtimePaths(env).operationLock, operation, options);
}
