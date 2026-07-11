import test from "node:test";
import assert from "node:assert/strict";
import { decideRoute } from "../src/routing.mjs";

const fetchedAt = new Date().toISOString();

function account(id, remaining, extra = {}) {
  return {
    id,
    label: id,
    loggedIn: true,
    fetchedAt,
    effectiveRemainingPercent: remaining,
    ...extra,
  };
}

function decide(overrides = {}) {
  return decideRoute({
    accounts: [account("account-1", 50), account("account-2", 80)],
    currentAccountId: "account-1",
    thresholdPercent: 2,
    staleAfterSeconds: 300,
    appRunning: true,
    ...overrides,
  });
}

test("does not bounce while the current account is above the threshold", () => {
  assert.deepEqual(decide(), {
    action: "stay",
    reasonCode: "current_above_threshold",
    targetAccountId: "account-1",
  });
});

test("prepares but does not interrupt a running desktop app at two percent", () => {
  const result = decide({
    accounts: [account("account-1", 2), account("account-2", 60)],
  });
  assert.equal(result.action, "prepare_switch");
  assert.equal(result.targetAccountId, "account-2");
});

test("switches at a safe closed-app boundary", () => {
  const result = decide({
    accounts: [account("account-1", 2), account("account-2", 60)],
    appRunning: false,
  });
  assert.equal(result.action, "switch");
  assert.equal(result.targetAccountId, "account-2");
});

test("closed desktop selects the higher account even before the warning line", () => {
  const result = decide({ appRunning: false });
  assert.equal(result.action, "switch");
  assert.equal(result.reasonCode, "startup_choose_strictly_higher");
  assert.equal(result.targetAccountId, "account-2");
});

test("stops when both accounts are at or below two percent", () => {
  const result = decide({
    accounts: [account("account-1", 2), account("account-2", 1)],
  });
  assert.equal(result.action, "stop");
});

test("closed desktop also stops when both accounts are at or below two percent", () => {
  const result = decide({
    accounts: [account("account-1", 1), account("account-2", 2)],
    appRunning: false,
  });
  assert.equal(result.action, "stop");
  assert.equal(result.reasonCode, "all_accounts_at_or_below_threshold");
});

test("closed desktop keeps the current account on an exact tie", () => {
  const result = decide({
    accounts: [account("account-1", 50), account("account-2", 50)],
    appRunning: false,
  });
  assert.equal(result.action, "stay");
  assert.equal(result.targetAccountId, "account-1");
});

test("unknown desktop identity fails closed", () => {
  const result = decide({ currentAccountId: null });
  assert.equal(result.action, "hold");
  assert.equal(result.reasonCode, "desktop_account_unknown");
});

test("stale current quota fails closed", () => {
  const stale = new Date(Date.now() - 600_000).toISOString();
  const result = decide({
    accounts: [account("account-1", 0, { fetchedAt: stale }), account("account-2", 80)],
  });
  assert.equal(result.action, "hold");
  assert.equal(result.reasonCode, "current_quota_stale");
});
