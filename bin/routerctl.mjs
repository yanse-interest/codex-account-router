#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { beginChatGPTLogin, verifyDistinctAccounts } from "../src/app-server-client.mjs";
import { auditExistingAutomations } from "../src/automation-audit.mjs";
import { ROUTER_BUILD } from "../src/build.mjs";
import {
  initializeRuntime,
  loadRuntime,
  mutateConfig,
  validateConfig,
} from "../src/config.mjs";
import { refreshRouterState, runDaemon } from "../src/daemon.mjs";
import {
  adoptAmbientAccount,
  bindDesktopCurrentByIdentity,
  checkCompatibility,
  getInstalledVersions,
  isChatGPTAppRunning,
  openBrowser,
  openChatGPT,
  quitChatGPTGracefully,
  recoverDesktopTransaction,
  renewCompatibilityForAppUpdate,
  switchDesktopAccount,
  verifyCompatibilitySmokeEvidence,
} from "../src/desktop.mjs";
import { assertSecureRegularFile, readJson, safeErrorCode } from "../src/io.mjs";
import { refreshLightweightQuota } from "../src/lightweight-quota.mjs";
import { runtimePaths } from "../src/paths.mjs";
import {
  markNotificationAction,
  markNotificationDelivered,
  readState,
  syncCompatibilityState,
  syncOperationalState,
} from "../src/state.mjs";
import { withUserOperationLock } from "../src/user-operation.mjs";

const projectRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function hasFlag(args, flag) {
  return args.includes(flag);
}

function optionValue(args, option) {
  const index = args.indexOf(option);
  return index >= 0 ? args[index + 1] : undefined;
}

function print(value, json = false) {
  if (json || typeof value !== "string") process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  else process.stdout.write(`${value}\n`);
}

function accountById(config, accountId) {
  const account = config.accounts.find((item) => item.id === accountId);
  if (!account) throw new Error("unknown_account");
  return account;
}

function friendlyError(error) {
  const messages = {
    unknown_account: "没有这个账号。",
    app_must_be_closed: "请先退出 ChatGPT，或使用显式的安全退出切换。",
    app_activity_unknown: "无法确认 ChatGPT 是否空闲，已停止切换。",
    account_auth_already_differs: "该账号目录已有不同认证；如确认替换，请显式使用 --replace。",
    desktop_account_unknown: "尚未确认桌面当前账号，请先执行 adopt。",
    version_not_approved: "当前 ChatGPT/Codex 版本尚未通过兼容性批准。",
    compatibility_renewal_not_eligible: "这次变化不属于可续批的已批准版本，需要完整兼容性验收。",
    app_must_be_closed_for_compatibility_renewal: "请先正常退出 ChatGPT，再重新验证兼容性。",
    app_signature_invalid: "ChatGPT 应用签名验证失败，未续签兼容性批准。",
    app_signature_identifier_mismatch: "ChatGPT 签名中的应用标识不匹配，未续签兼容性批准。",
    app_signature_team_mismatch: "ChatGPT 签名团队不匹配，未续签兼容性批准。",
    compatibility_renewal_return_failed: "兼容性往返测试未能确认回到原账号；请保持 ChatGPT 关闭并人工检查。",
    incompatible_app_bundle: "ChatGPT 应用标识已变化，自动切换已关闭。",
    app_did_not_quit: "ChatGPT 未在安全等待时间内退出，未切换账号。",
    no_account_above_threshold: "没有额度新鲜且高于 2% 的账号。",
    routerd_already_running: "路由服务已经在运行。",
    not_logged_in: "该账号尚未登录。",
    identity_unavailable: "无法从官方 App Server 确认账号身份；未保存桌面映射。",
    identity_mismatch: "当前桌面与所选账号不是同一账号；未保存桌面映射。",
    duplicate_account_identity: "两个槽位登录成了同一个账号；请重新登录其中一个槽位。",
    probe_failed: "额度探测失败。",
    reauthentication_required: "账号授权已失效，请重新登录。",
    quota_probe_rate_limited: "额度读取请求过于频繁，请稍后重试。",
    quota_probe_temporarily_unavailable: "额度服务暂时不可用，请稍后重试。",
    app_server_busy: "官方 App Server 正忙，请稍后重试。",
    operation_locked: "另一个路由器操作正在执行，请稍后重试。",
    ambient_identity_not_unique: "无法证明桌面认证只匹配唯一槽位，已停止。",
    desktop_mapping_stale: "桌面映射已陈旧，ambient 认证与记录槽位不一致，已停止。",
    transaction_recovery_requires_closed_app: "检测到未完成的认证事务；请完全退出 ChatGPT 后重试恢复。",
    transaction_recovery_ambiguous: "认证事务残留状态存在歧义，已停止并保留现场供独立检查。",
    transaction_journal_invalid: "认证事务日志无效，已停止并保留现场供独立检查。",
    transaction_journal_unreadable: "认证事务日志无法读取，已停止并保留现场供独立检查。",
    orphaned_auth_transaction_files: "发现没有可信事务日志的认证临时文件，已停止并保留现场。",
    transaction_recovery_failed: "认证事务自动恢复失败，已停止并保留现场。",
    bidirectional_smoke_required_for_build: "当前 router build 尚无匹配版本的双向 smoke 证据。",
    router_build_mismatch: "运行时配置与当前 router build 不一致，自动切换保持关闭。",
    app_server_exit_failed: "App Server 最终未能确认退出，已停止后续操作。",
    app_server_process_group_residual: "App Server 进程组仍有残留，已停止后续操作。",
    app_server_request_failed: "官方 App Server 本次请求失败，请稍后重试；如持续出现请重新登录该账号。",
    app_server_request_timeout: "官方 App Server 响应超时，请稍后重试。",
    app_server_exited: "官方 App Server 意外退出，请稍后重试。",
    app_server_not_running: "官方 App Server 未能启动，请稍后重试。",
    app_exit_not_stable: "ChatGPT 没有保持完全退出，已停止切换。",
    app_did_not_reopen: "账号已切换，但 ChatGPT 未能自动重新打开，请手动打开。",
    auth_copy_verification_failed: "切换后的账号身份校验失败，认证文件已回滚。",
    lock_helper_timeout: "路由器互斥锁响应超时，请稍后重试。",
    lock_helper_failed: "路由器互斥锁不可用，请重新启动账号路由器。",
    interactive_parent_exited: "账号路由器菜单已退出，登录已安全取消。",
    interactive_login_cancelled: "登录已安全取消。",
  };
  return messages[error?.message] ||
    `操作失败（${safeErrorCode(error)}）；未输出认证或账号私密信息。`;
}

function formatState(state) {
  const lines = [];
  for (const account of state.accounts ?? []) {
    const remaining = Number.isFinite(account.effectiveRemainingPercent)
      ? `${account.effectiveRemainingPercent}%`
      : "未知";
    const badges = [account.reportAccount ? "日报账号" : null, account.planType]
      .filter(Boolean)
      .join(" · ");
    const error = account.errorCode ? friendlyError({ message: account.errorCode }) : null;
    lines.push(
      `${account.label}: ${remaining}${badges ? ` (${badges})` : ""}${error ? ` · ${error}` : ""}`,
    );
  }
  lines.push(`桌面账号: ${state.desktop?.currentAccountId ?? "未确认"}`);
  lines.push(`路由状态: ${state.route?.action ?? "hold"} / ${state.route?.reasonCode ?? "unknown"}`);
  if (state.desktop?.preparedSwitchTarget) {
    lines.push(`已准备切换: ${state.desktop.preparedSwitchTarget}`);
  }
  const autoStatus = {
    disabled: "自动关闭",
    enabled_paused: "已启用但暂停",
    enabled_ready: "已启用并就绪",
  }[state.automationStatus] ?? "状态未知";
  lines.push(`自动路由: ${autoStatus}`);
  const notificationStatus = {
    monitoring: "监控中",
    pending: "待发送",
    delivered: "已提醒",
  }[state.notification?.status] ?? "状态未知";
  lines.push(`主动提醒: ${notificationStatus}`);
  lines.push(`兼容性: ${state.compatibility?.approved ? "已批准" : "未批准"} / ${state.compatibility?.reasonCode ?? "unknown"}`);
  lines.push(`Router build: ${state.compatibility?.installed?.routerBuild ?? ROUTER_BUILD}`);
  return lines.join("\n");
}

async function doctor(config, { json = false } = {}) {
  const checks = [];
  const compatibility = await checkCompatibility(config);
  checks.push({
    id: "app_bundle",
    ok: compatibility.bundleMatches,
    detail: compatibility.reasonCode,
  });
  for (const account of config.accounts) {
    try {
      await assertSecureRegularFile(path.join(account.home, "auth.json"));
      checks.push({ id: `${account.id}_auth`, ok: true, detail: "secure" });
    } catch (error) {
      checks.push({
        id: `${account.id}_auth`,
        ok: false,
        detail: error?.code === "ENOENT" ? "not_initialized" : "permission_or_type_invalid",
      });
    }
  }
  const result = {
    ok: checks.every((check) => check.ok || check.detail === "not_initialized"),
    checks,
    compatibility,
  };
  print(result, json);
}

function usage() {
  return `Codex 双账号路由器

routerctl init [--project-config FILE]
routerctl doctor [--json]
routerctl status [--json]
routerctl events [--json]
routerctl refresh [--json]
routerctl quota refresh [--json]
routerctl daemon
routerctl login ACCOUNT
routerctl adopt ACCOUNT [--replace] [--quit-app] [--reopen]
routerctl bind-current ACCOUNT
routerctl accounts verify
routerctl switch ACCOUNT [--quit-app] [--reopen] [--smoke-test]
routerctl compatibility check [--json]
routerctl compatibility approve
routerctl compatibility renew [--quit-app] [--reopen]
routerctl pause | resume
routerctl auto on | off
routerctl notification delivered|action NOTIFICATION_ID
routerctl automation audit [--json]
`;
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];
  const json = hasFlag(args, "--json");
  if (!command || command === "help" || command === "--help") {
    print(usage());
    return;
  }

  if (command === "init") {
    const projectConfig = optionValue(args, "--project-config") || path.join(projectRoot, "resources", "config.example.json");
    const { config, paths } = await initializeRuntime({ projectConfig });
    print({ initialized: true, runtimeRoot: paths.root, accounts: config.accounts.map((item) => item.id) }, json);
    return;
  }

  if (command === "doctor" && optionValue(args, "--project-config")) {
    const config = validateConfig(
      JSON.parse(await fs.readFile(optionValue(args, "--project-config"), "utf8")),
    );
    await doctor(config, { json });
    return;
  }

  const { config, paths } = await loadRuntime();
  if (!["daemon", "events", "notification", "status", "quota"].includes(command)) {
    await withUserOperationLock(async () => {
      const { config: currentConfig } = await loadRuntime();
      await recoverDesktopTransaction(currentConfig);
    });
  }
  if (command === "doctor") {
    await doctor(config, { json });
    return;
  }
  if (command === "status") {
    const state = await readState(paths);
    print(json ? state : formatState(state), json);
    return;
  }
  if (command === "events") {
    print(await readJson(paths.routingEvents, { version: 1, events: [] }), json);
    return;
  }
  if (command === "refresh") {
    const state = await refreshRouterState(config, paths, { allowSwitch: false });
    print(json ? state : formatState(state), json);
    return;
  }
  if (command === "quota" && args[1] === "refresh") {
    print(await refreshLightweightQuota(config, paths), json);
    return;
  }
  if (command === "daemon") {
    await runDaemon(config, paths);
    return;
  }
  if (command === "login") {
    const result = await withUserOperationLock(async () => {
      const { config: currentConfig } = await loadRuntime();
      const account = accountById(currentConfig, args[1]);
      const login = await beginChatGPTLogin(currentConfig, account, {
        openBrowser,
        env: process.env,
      });
      return { accountId: account.id, loggedIn: login.success, planType: login.planType };
    });
    print(result, json);
    return;
  }
  if (command === "adopt") {
    const result = await withUserOperationLock(async () => {
      const { config: currentConfig } = await loadRuntime();
      const quit = hasFlag(args, "--quit-app");
      const reopen = hasFlag(args, "--reopen");
      if (await isChatGPTAppRunning()) {
        if (!quit) throw new Error("app_must_be_closed");
        await quitChatGPTGracefully();
      }
      const adopted = await adoptAmbientAccount(currentConfig, args[1], {
        replace: hasFlag(args, "--replace"),
      });
      if (reopen) await openChatGPT(currentConfig);
      return adopted;
    });
    print(result, json);
    return;
  }
  if (command === "bind-current") {
    const result = await withUserOperationLock(async () => {
      const { config: currentConfig } = await loadRuntime();
      return bindDesktopCurrentByIdentity(currentConfig, args[1]);
    });
    print(result, json);
    return;
  }
  if (command === "accounts" && args[1] === "verify") {
    const result = await verifyDistinctAccounts(config);
    print(result, json);
    return;
  }
  if (command === "switch") {
    const target = args[1];
    const result = await withUserOperationLock(async () => {
      const { config: currentConfig } = await loadRuntime();
      accountById(currentConfig, target);
      const quit = hasFlag(args, "--quit-app");
      const reopen = hasFlag(args, "--reopen");
      if (await isChatGPTAppRunning()) {
        if (!quit) throw new Error("app_must_be_closed");
        await quitChatGPTGracefully();
      }
      const switched = await switchDesktopAccount(currentConfig, target, {
        requireApprovedVersion: !hasFlag(args, "--smoke-test"),
        smokeTest: hasFlag(args, "--smoke-test"),
      });
      if (reopen) await openChatGPT(currentConfig);
      return switched;
    });
    print(result, json);
    return;
  }
  if (command === "compatibility" && args[1] === "check") {
    const compatibility = await checkCompatibility(config);
    const state = await syncCompatibilityState(paths, compatibility);
    print(json ? state : formatState(state), json);
    return;
  }
  if (command === "compatibility" && args[1] === "approve") {
    const result = await mutateConfig(async (currentConfig) => {
      const smoke = await verifyCompatibilitySmokeEvidence(currentConfig);
      if (smoke.installed.bundleIdentifier !== currentConfig.desktop.bundleIdentifier) {
        throw new Error("incompatible_app_bundle");
      }
      currentConfig.desktop.approvedAppVersion = smoke.installed.appVersion;
      currentConfig.desktop.approvedCodexVersion = smoke.installed.codexVersion;
      currentConfig.desktop.approvedRouterBuild = ROUTER_BUILD;
      currentConfig.desktop.autoSwitchWhenSafe = false;
      return {
        approved: true,
        appVersion: smoke.installed.appVersion,
        codexVersion: smoke.installed.codexVersion,
        routerBuild: ROUTER_BUILD,
        autoSwitchWhenSafe: false,
      };
    });
    const latestConfig = (await loadRuntime()).config;
    await syncOperationalState(paths, {
      paused: latestConfig.paused,
      autoSwitchWhenSafe: latestConfig.desktop.autoSwitchWhenSafe,
    });
    print(result, json);
    return;
  }
  if (command === "compatibility" && args[1] === "renew") {
    const result = await mutateConfig((currentConfig) =>
      renewCompatibilityForAppUpdate(currentConfig, {
        quitRunningApp: hasFlag(args, "--quit-app"),
      }),
    );
    const latestConfig = (await loadRuntime()).config;
    await syncOperationalState(paths, {
      paused: latestConfig.paused,
      autoSwitchWhenSafe: latestConfig.desktop.autoSwitchWhenSafe,
    });
    if (hasFlag(args, "--reopen")) await openChatGPT(latestConfig);
    print(result, json);
    return;
  }
  if (command === "pause" || command === "resume") {
    const result = await mutateConfig((currentConfig) => {
      currentConfig.paused = command === "pause";
      return { paused: currentConfig.paused };
    });
    await syncOperationalState(paths, {
      paused: result.paused,
      autoSwitchWhenSafe: (await loadRuntime()).config.desktop.autoSwitchWhenSafe,
    });
    print(result, json);
    return;
  }
  if (command === "auto" && ["on", "off"].includes(args[1])) {
    const result = await mutateConfig(async (currentConfig) => {
      if (args[1] === "on") {
        const compatibility = await checkCompatibility(currentConfig);
        if (!compatibility.approved) throw new Error("version_not_approved");
        await verifyCompatibilitySmokeEvidence(currentConfig);
      }
      currentConfig.desktop.autoSwitchWhenSafe = args[1] === "on";
      return { autoSwitchWhenSafe: currentConfig.desktop.autoSwitchWhenSafe };
    });
    const latestConfig = (await loadRuntime()).config;
    await syncOperationalState(paths, {
      paused: latestConfig.paused,
      autoSwitchWhenSafe: result.autoSwitchWhenSafe,
    });
    print(result, json);
    return;
  }
  if (command === "notification" && ["delivered", "action"].includes(args[1])) {
    const id = args[2];
    if (typeof id !== "string" || id.length < 8 || id.length > 100) {
      throw new Error("notification_id_invalid");
    }
    const result = args[1] === "delivered"
      ? await markNotificationDelivered(paths, id)
      : await markNotificationAction(paths, id);
    print(result, json);
    return;
  }
  if (command === "automation" && args[1] === "audit") {
    print(await auditExistingAutomations(config), json);
    return;
  }
  throw new Error("unknown_command");
}

main().catch((error) => {
  process.stderr.write(`${friendlyError(error)}\n`);
  process.exitCode = 1;
});
