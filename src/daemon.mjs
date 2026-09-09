import { probeAccount } from "./app-server-client.mjs";
import {
  checkCompatibility,
  isChatGPTAppRunning,
  readDesktopCurrent,
  recoverDesktopTransaction,
  switchDesktopAccount,
} from "./desktop.mjs";
import { publicAccountSnapshot } from "./rate-limits.mjs";
import { decideRoute } from "./routing.mjs";
import { writeState } from "./state.mjs";
import { loadRuntime, withOperationLock } from "./config.mjs";
import { acquireProcessLock } from "./lock.mjs";
import { safeErrorCode } from "./io.mjs";

export async function refreshRouterState(config, paths, { allowSwitch = false, env = process.env } = {}) {
  const [probes, appRunning, desktopCurrent, compatibility] = await Promise.all([
    Promise.all(config.accounts.map((account) => probeAccount(config, account))),
    isChatGPTAppRunning(env),
    readDesktopCurrent(env),
    checkCompatibility(config),
  ]);
  const accounts = probes.map(publicAccountSnapshot);
  let route = decideRoute({
    accounts,
    currentAccountId: desktopCurrent.accountId,
    thresholdPercent: config.warningThresholdPercent,
    staleAfterSeconds: config.staleAfterSeconds,
    appRunning,
  });
  const observedRoute = { ...route };
  let currentAccountId = desktopCurrent.accountId;
  let currentAccountObservedAt = desktopCurrent.updatedAt;
  let preparedSwitchTarget = route.action === "prepare_switch" || route.action === "switch"
    ? route.targetAccountId
    : null;

  const maySwitch =
    allowSwitch &&
    !config.paused &&
    config.desktop.autoSwitchWhenSafe &&
    route.action === "switch" &&
    !appRunning &&
    compatibility.approved;
  if (maySwitch) {
    try {
      const result = await withOperationLock(async () => {
        const { config: lockedConfig } = await loadRuntime(env);
        await recoverDesktopTransaction(lockedConfig, { env });
        if (lockedConfig.paused || !lockedConfig.desktop.autoSwitchWhenSafe) {
          throw new Error("automatic_switch_disabled");
        }
        if (await isChatGPTAppRunning(env)) throw new Error("app_must_be_closed");
        const lockedRoute = decideRoute({
          accounts,
          currentAccountId: (await readDesktopCurrent(env)).accountId,
          thresholdPercent: lockedConfig.warningThresholdPercent,
          staleAfterSeconds: lockedConfig.staleAfterSeconds,
          appRunning: false,
        });
        if (lockedRoute.action !== "switch" || lockedRoute.targetAccountId !== route.targetAccountId) {
          throw new Error("route_changed_before_switch");
        }
        return switchDesktopAccount(lockedConfig, route.targetAccountId, { env });
      }, env);
      currentAccountId = result.accountId;
      currentAccountObservedAt = (await readDesktopCurrent(env)).updatedAt;
      preparedSwitchTarget = null;
      route = {
        action: "stay",
        reasonCode: result.switched ? "automatic_switch_complete" : "already_selected",
        targetAccountId: result.accountId,
      };
    } catch {
      route = {
        action: "hold",
        reasonCode: "automatic_switch_failed_closed",
        targetAccountId: route.targetAccountId,
      };
    }
  } else if (route.action === "switch" && !compatibility.approved) {
    route = {
      action: "prepare_switch",
      reasonCode: compatibility.reasonCode,
      targetAccountId: route.targetAccountId,
    };
  } else if (route.action === "switch" && !config.desktop.autoSwitchWhenSafe) {
    route = {
      action: "prepare_switch",
      reasonCode: "automatic_switch_disabled",
      targetAccountId: route.targetAccountId,
    };
  }

  const { config: latestConfig } = await loadRuntime(env);
  return writeState(paths, {
    accounts,
    route,
    desktop: {
      currentAccountId,
      currentAccountStatus: currentAccountId ? "mapped" : "unknown",
      currentAccountSource: "desktop_mapping",
      currentAccountObservedAt,
      appRunning,
      preparedSwitchTarget,
    },
    compatibility,
    paused: latestConfig.paused,
    autoSwitchWhenSafe: latestConfig.desktop.autoSwitchWhenSafe,
  }, {
    observedRoute,
    observedCurrentAccountId: desktopCurrent.accountId,
    thresholdPercent: latestConfig.warningThresholdPercent,
  });
}

export async function runDaemon(config, paths, { env = process.env } = {}) {
  let daemonLock;
  try {
    daemonLock = await acquireProcessLock(paths.daemonLock);
  } catch (error) {
    if (error?.message === "operation_locked") throw new Error("routerd_already_running");
    throw error;
  }
  let stopped = false;
  const stop = () => {
    stopped = true;
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    await withOperationLock(async () => {
      const { config: startupConfig } = await loadRuntime(env);
      await recoverDesktopTransaction(startupConfig, { env });
    }, env);
    while (!stopped) {
      const { config: currentConfig } = await loadRuntime(env);
      try {
        await refreshRouterState(currentConfig, paths, { allowSwitch: true, env });
      } catch (error) {
        const { config: latestConfig } = await loadRuntime(env);
        await writeState(paths, {
          accounts: [],
          route: { action: "hold", reasonCode: safeErrorCode(error), targetAccountId: null },
          desktop: { currentAccountId: null, appRunning: null, preparedSwitchTarget: null },
          compatibility: await checkCompatibility(currentConfig),
          paused: latestConfig.paused,
          autoSwitchWhenSafe: latestConfig.desktop.autoSwitchWhenSafe,
        });
      }
      const waitUntil = Date.now() + currentConfig.pollIntervalSeconds * 1000;
      while (!stopped && Date.now() < waitUntil) {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  } finally {
    await daemonLock.release();
  }
}
