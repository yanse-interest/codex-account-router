import { readJson, writeJsonAtomic } from "./io.mjs";

export async function readState(paths) {
  return readJson(paths.state, {
    version: 1,
    updatedAt: null,
    accounts: [],
    route: { action: "hold", reasonCode: "not_started", targetAccountId: null },
    desktop: { currentAccountId: null, appRunning: null, preparedSwitchTarget: null },
    compatibility: { approved: false, reasonCode: "not_checked", installed: null },
    paused: false,
    autoSwitchWhenSafe: false,
    automationStatus: "disabled",
  });
}

export async function writeState(paths, state) {
  const autoSwitchWhenSafe = state.autoSwitchWhenSafe === true;
  const paused = state.paused === true;
  const safeState = {
    version: 1,
    updatedAt: new Date().toISOString(),
    accounts: state.accounts,
    route: state.route,
    desktop: state.desktop,
    compatibility: state.compatibility,
    paused,
    autoSwitchWhenSafe,
    automationStatus: !autoSwitchWhenSafe
      ? "disabled"
      : paused
        ? "enabled_paused"
        : "enabled_ready",
  };
  await writeJsonAtomic(paths.state, safeState);
  return safeState;
}
