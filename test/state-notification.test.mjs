import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runtimePaths } from "../src/paths.mjs";
import {
  markNotificationAction,
  markNotificationDelivered,
  syncCompatibilityState,
  syncOperationalState,
  writeState,
} from "../src/state.mjs";

function account(id, label, remaining, resetsAt) {
  return {
    id,
    label,
    loggedIn: true,
    fetchedAt: new Date().toISOString(),
    effectiveRemainingPercent: remaining,
    windows: [{
      limitId: "codex",
      kind: "primary",
      remainingPercent: remaining,
      windowDurationMins: 300,
      resetsAt,
    }],
  };
}

function snapshot(accounts, route, overrides = {}) {
  return {
    accounts,
    route,
    desktop: {
      currentAccountId: "private-current-id",
      appRunning: true,
      preparedSwitchTarget: route.targetAccountId,
    },
    compatibility: { approved: true, reasonCode: "approved", installed: {} },
    paused: false,
    autoSwitchWhenSafe: true,
    ...overrides,
  };
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-state-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const paths = runtimePaths({ CAR_RUNTIME_DIR: root });
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  await fs.writeFile(paths.config, JSON.stringify({
    paused: false,
    desktop: { autoSwitchWhenSafe: true },
  }), { mode: 0o600 });
  return paths;
}

test("low-quota notification is armed by a crossing and deduplicated", async (t) => {
  const paths = await fixture(t);
  const high = [
    account("private-current-id", "private-user-at-example", 3, 1000),
    account("private-target-id", "接力账号", 80, 2000),
  ];
  const stay = { action: "stay", reasonCode: "current_above_threshold", targetAccountId: high[0].id };
  let state = await writeState(paths, snapshot(high, stay), { thresholdPercent: 2 });
  assert.equal(state.notification.status, "monitoring");

  const low = [account(high[0].id, high[0].label, 2, 1000), high[1]];
  const prepare = {
    action: "prepare_switch",
    reasonCode: "current_at_or_below_threshold",
    targetAccountId: high[1].id,
  };
  state = await writeState(paths, snapshot(low, prepare), { thresholdPercent: 2 });
  assert.equal(state.notification.status, "pending");
  assert.equal(state.notification.lowRemainingPercent, 2);
  assert.equal(state.notification.targetRemainingPercent, 80);
  const firstId = state.notification.id;

  state = await writeState(paths, snapshot(low, prepare), { thresholdPercent: 2 });
  assert.equal(state.notification.id, firstId);
  const ledger = JSON.parse(await fs.readFile(paths.routingEvents, "utf8"));
  assert.equal(ledger.events.filter((event) => event.type === "low_quota_notification_queued").length, 1);
  const encodedLedger = JSON.stringify(ledger);
  assert.equal(encodedLedger.includes("private-current-id"), false);
  assert.equal(encodedLedger.includes("private-user-at-example"), false);
  const encodedControl = await fs.readFile(paths.routingControl, "utf8");
  assert.equal(encodedControl.includes("private-current-id"), false);
  assert.equal(encodedControl.includes("private-target-id"), false);

  const receipt = await markNotificationDelivered(paths, firstId);
  assert.equal(receipt.status, "delivered");
  state = await writeState(paths, snapshot(low, prepare), { thresholdPercent: 2 });
  assert.equal(state.notification.id, firstId);
  assert.equal(state.notification.status, "delivered");
  const actionReceipt = await markNotificationAction(paths, firstId);
  assert.equal(typeof actionReceipt.actionAt, "string");
  const finalLedger = JSON.parse(await fs.readFile(paths.routingEvents, "utf8"));
  assert.equal(finalLedger.events.some((event) => event.type === "low_quota_notification_delivered"), true);
  assert.equal(finalLedger.events.some((event) => event.type === "low_quota_notification_action"), true);
});

test("recovery and a new quota window re-arm notification delivery", async (t) => {
  const paths = await fixture(t);
  const target = account("account-2", "账号 2", 70, 2000);
  const route = (action, reasonCode, targetAccountId) => ({ action, reasonCode, targetAccountId });
  await writeState(paths, snapshot([
    account("private-current-id", "账号 1", 10, 1000), target,
  ], route("stay", "current_above_threshold", "private-current-id")), { thresholdPercent: 2 });
  let state = await writeState(paths, snapshot([
    account("private-current-id", "账号 1", 2, 1000), target,
  ], route("prepare_switch", "current_at_or_below_threshold", target.id)), { thresholdPercent: 2 });
  const firstId = state.notification.id;

  state = await writeState(paths, snapshot([
    account("private-current-id", "账号 1", 8, 1000), target,
  ], route("stay", "current_above_threshold", "private-current-id")), { thresholdPercent: 2 });
  assert.equal(state.notification.status, "monitoring");
  state = await writeState(paths, snapshot([
    account("private-current-id", "账号 1", 1, 1000), target,
  ], route("prepare_switch", "current_at_or_below_threshold", target.id)), { thresholdPercent: 2 });
  assert.notEqual(state.notification.id, firstId);
  const secondId = state.notification.id;

  state = await writeState(paths, snapshot([
    account("private-current-id", "账号 1", 1, 3000), target,
  ], route("prepare_switch", "current_at_or_below_threshold", target.id)), { thresholdPercent: 2 });
  assert.notEqual(state.notification.id, secondId);

  const completed = snapshot([
    account("private-current-id", "账号 1", 1, 3000), target,
  ], route("stay", "automatic_switch_complete", target.id), {
    desktop: { currentAccountId: target.id, appRunning: false, preparedSwitchTarget: null },
  });
  state = await writeState(paths, completed, {
    observedRoute: route("switch", "current_at_or_below_threshold", target.id),
    observedCurrentAccountId: "private-current-id",
    thresholdPercent: 2,
  });
  assert.equal(state.notification.status, "monitoring");

  state = await writeState(paths, snapshot([
    account("private-current-id", "账号 1", 1, 3000), target,
  ], route("prepare_switch", "current_at_or_below_threshold", target.id)), { thresholdPercent: 2 });
  assert.equal(state.notification.status, "monitoring");
});

test("an initial low observation does not invent a threshold crossing", async (t) => {
  const paths = await fixture(t);
  const accounts = [
    account("private-current-id", "账号 1", 2, 1000),
    account("account-2", "账号 2", 50, 2000),
  ];
  const state = await writeState(paths, snapshot(accounts, {
    action: "prepare_switch",
    reasonCode: "current_at_or_below_threshold",
    targetAccountId: "account-2",
  }), { thresholdPercent: 2 });
  assert.equal(state.notification.status, "monitoring");
});

test("pause projection is immediate and stale state writers reload config", async (t) => {
  const paths = await fixture(t);
  const accounts = [
    account("private-current-id", "账号 1", 20, 1000),
    account("account-2", "账号 2", 30, 2000),
  ];
  const stay = { action: "stay", reasonCode: "current_above_threshold", targetAccountId: "private-current-id" };
  await writeState(paths, snapshot(accounts, stay), { thresholdPercent: 2 });
  await fs.writeFile(paths.config, JSON.stringify({
    paused: true,
    desktop: { autoSwitchWhenSafe: true },
  }), { mode: 0o600 });
  let state = await syncOperationalState(paths, { paused: true, autoSwitchWhenSafe: true });
  assert.equal(state.automationStatus, "enabled_paused");

  state = await writeState(paths, snapshot(accounts, stay, { paused: false }), { thresholdPercent: 2 });
  assert.equal(state.paused, true);
  assert.equal(state.automationStatus, "enabled_paused");
});

test("compatibility refresh updates only compatibility and preserves operational state", async (t) => {
  const paths = await fixture(t);
  const accounts = [
    account("private-current-id", "账号 1", 20, 1000),
    account("account-2", "账号 2", 30, 2000),
  ];
  const stay = { action: "stay", reasonCode: "current_above_threshold", targetAccountId: "private-current-id" };
  const before = await writeState(paths, snapshot(accounts, stay), { thresholdPercent: 2 });
  const compatibility = {
    approved: false,
    renewalEligible: true,
    reasonCode: "official_update_renewal_available",
    installed: { appVersion: "new-app", codexVersion: "new-cli", routerBuild: "same-build" },
  };
  const after = await syncCompatibilityState(paths, compatibility);
  assert.deepEqual(after.accounts, before.accounts);
  assert.deepEqual(after.route, before.route);
  assert.deepEqual(after.desktop, before.desktop);
  assert.deepEqual(after.notification, before.notification);
  assert.deepEqual(after.compatibility, compatibility);
});
