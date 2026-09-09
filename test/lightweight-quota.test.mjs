import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  confirmCurrentAccountSlot,
  normalizeQuotaUsage,
  refreshLightweightQuota,
  requestQuotaUsage,
} from "../src/lightweight-quota.mjs";
import { runtimePaths } from "../src/paths.mjs";
import { readState, syncQuotaDisplayState } from "../src/state.mjs";

function usagePayload(userId = "user-1", accountId = "workspace-1", used = 12) {
  return {
    user_id: userId,
    account_id: accountId,
    plan_type: "plus",
    rate_limit: {
      primary_window: { used_percent: used, limit_window_seconds: 18_000, reset_at: 1_893_450_000 },
      secondary_window: { used_percent: used + 10, limit_window_seconds: 604_800, reset_at: 1_893_900_000 },
    },
    additional_rate_limits: [{
      limit_name: "codex", metered_feature: "code_review",
      rate_limit: { primary_window: { used_percent: 99, limit_window_seconds: 18_000 } },
    }],
  };
}

function jwt(userId) {
  const payload = Buffer.from(JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_user_id: userId },
  })).toString("base64url");
  return `x.${payload}.x`;
}

async function writeAuth(home, userId, accountId, accessToken) {
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { access_token: accessToken, id_token: jwt(userId), account_id: accountId },
  }), { mode: 0o600 });
}

function fakeRequest(status, body, headers = {}) {
  let calls = 0;
  const impl = (_url, options, callback) => {
    calls += 1;
    assert.equal(options.method, "GET");
    assert.equal(options.agent, false);
    const req = new EventEmitter();
    req.end = () => queueMicrotask(() => {
      const res = new PassThrough();
      res.headers = headers;
      res.statusCode = status;
      callback(res);
      res.end(body);
    });
    req.destroy = (error) => req.emit("error", error);
    return req;
  };
  return { impl, count: () => calls };
}

test("lightweight GET counts exact body bytes and never follows or retries", async () => {
  const body = JSON.stringify(usagePayload());
  const success = fakeRequest(200, body);
  const result = await requestQuotaUsage({ requestImpl: success.impl });
  assert.equal(result.responseBodyBytes, Buffer.byteLength(body));
  assert.equal(success.count(), 1);
  for (const status of [302, 401, 403, 429, 500]) {
    const failure = fakeRequest(status, "{}", { location: "https://example.invalid" });
    await assert.rejects(requestQuotaUsage({ requestImpl: failure.impl }));
    assert.equal(failure.count(), 1);
  }
});

test("body and absolute time limits bound declared, streamed, no-socket and trickle responses", async () => {
  for (const headers of [{}, { "content-length": "1000" }]) {
    const mock = fakeRequest(200, "x".repeat(100), headers);
    await assert.rejects(requestQuotaUsage({ requestImpl: mock.impl, maxBodyBytes: 32 }),
      /quota_response_too_large/);
  }
  for (const streaming of [false, true]) {
    let destroyed = false;
    let interval;
    const impl = (_url, _options, callback) => {
      const req = new EventEmitter();
      req.end = () => {
        if (!streaming) return;
        const res = new PassThrough();
        res.headers = {};
        res.statusCode = 200;
        callback(res);
        interval = setInterval(() => res.write(" "), 5);
      };
      req.destroy = (error) => { destroyed = true; clearInterval(interval); req.emit("error", error); };
      return req;
    };
    await assert.rejects(requestQuotaUsage({ requestImpl: impl, timeoutMs: 40 }),
      /quota_request_timeout/);
    assert.equal(destroyed, true);
  }
});

test("normalization preserves namespaced additional limits without replacing primary Codex quota", () => {
  const normalized = normalizeQuotaUsage(usagePayload());
  assert.equal(normalized.effectiveRemainingPercent, 78);
  assert.equal(normalized.windows.find((window) => window.limitId === "codex").remainingPercent, 88);
  assert.equal(normalized.windows.find((window) => window.limitId === "additional:codex").remainingPercent, 1);
  assert.throws(() => normalizeQuotaUsage({ rate_limit: { primary_window: { used_percent: 101 } } }),
    /quota_response_invalid/);
});

test("current identity requires a unique user plus workspace tuple", () => {
  const identities = [
    { accountSlot: "account-1", identity: { userId: "u1", accountId: "shared" } },
    { accountSlot: "account-2", identity: { userId: "u2", accountId: "shared" } },
  ];
  assert.deepEqual(confirmCurrentAccountSlot({ userId: "u2", accountId: "shared" }, identities),
    { status: "confirmed", accountSlot: "account-2" });
  assert.deepEqual(confirmCurrentAccountSlot({ userId: "other", accountId: "shared" }, identities),
    { status: "unknown", accountSlot: null });
  assert.equal(confirmCurrentAccountSlot(identities[0].identity, [identities[0], identities[0]]).status,
    "ambiguous");
});

test("one click reads both slots, verifies current identity, repairs only public state and stores no secrets", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "quota-two-slot-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const ambient = path.join(root, "ambient");
  const firstHome = path.join(root, "slot-1");
  const secondHome = path.join(root, "slot-2");
  await writeAuth(ambient, "u1", "w1", "ambient-token");
  await writeAuth(firstHome, "u1", "w1", "old-slot-token");
  await writeAuth(secondHome, "u2", "w2", "second-token");
  const paths = runtimePaths({ CAR_RUNTIME_DIR: path.join(root, "runtime") });
  await fs.mkdir(paths.root, { mode: 0o700 });
  await fs.writeFile(paths.state, JSON.stringify({
    version: 2, desktop: { currentAccountId: "account-2" }, accounts: [],
    quotaDisplay: { status: "unavailable", accounts: [] },
  }), { mode: 0o600 });
  const config = { ambientCodexHome: ambient, accounts: [
    { id: "account-1", home: firstHome }, { id: "account-2", home: secondHome },
  ] };
  const tokens = [];
  const display = await refreshLightweightQuota(config, paths, { request: async (auth) => {
    tokens.push(auth.accessToken);
    const payload = auth.accountId === "w1" ? usagePayload("u1", "w1", 10) : usagePayload("u2", "w2", 60);
    return { payload, responseBodyBytes: Buffer.byteLength(JSON.stringify(payload)), requestCount: 1 };
  } });
  assert.deepEqual(tokens, ["ambient-token", "second-token"]);
  assert.equal(display.requestCount, 2);
  assert.equal(display.currentAccountStatus, "confirmed");
  assert.equal(display.currentAccountSlot, "account-1");
  assert.deepEqual(display.accounts.map((item) => item.effectiveRemainingPercent), [80, 30]);
  const state = await readState(paths);
  assert.equal(state.desktop.currentAccountId, "account-1");
  assert.equal(state.desktop.currentAccountStatus, "confirmed");
  assert.equal(state.desktop.currentAccountSource, "ambient_identity");
  assert.equal(typeof state.desktop.currentAccountObservedAt, "string");
  await assert.rejects(fs.access(paths.desktopCurrent), (error) => error?.code === "ENOENT");
  const stored = await fs.readFile(paths.state, "utf8");
  for (const secret of ["ambient-token", "old-slot-token", "second-token", "u1", "u2", "w1", "w2"]) {
    assert.ok(!stored.includes(secret));
  }
});

test("identity mismatch and partial failure retain only that slot's prior cache and count both GETs", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "quota-partial-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const homes = [path.join(root, "ambient"), path.join(root, "one"), path.join(root, "two")];
  await writeAuth(homes[0], "u1", "w1", "ambient");
  await writeAuth(homes[1], "u1", "w1", "one");
  await writeAuth(homes[2], "u2", "w2", "two");
  const paths = runtimePaths({ CAR_RUNTIME_DIR: path.join(root, "runtime") });
  const config = { ambientCodexHome: homes[0], accounts: [
    { id: "account-1", home: homes[1] }, { id: "account-2", home: homes[2] },
  ] };
  let round = 0;
  await refreshLightweightQuota(config, paths, { request: async (auth) => ({
    payload: auth.accountId === "w1" ? usagePayload("u1", "w1", 10) : usagePayload("u2", "w2", 20),
    responseBodyBytes: 100, requestCount: 1,
  }) });
  await assert.rejects(refreshLightweightQuota(config, paths, { request: async (auth) => {
    round += 1;
    if (auth.accountId === "w1") return {
      payload: usagePayload("wrong-user", "w1", 99), responseBodyBytes: 120, requestCount: 1,
    };
    const error = new Error("quota_rate_limited");
    error.responseBodyBytes = 20;
    throw error;
  } }), /quota_refresh_failed/);
  assert.equal(round, 2);
  const display = (await readState(paths)).quotaDisplay;
  assert.equal(display.status, "error");
  assert.equal(display.requestCount, 2);
  assert.equal(display.responseBodyBytes, 140);
  assert.deepEqual(display.accounts.map((item) => item.effectiveRemainingPercent), [80, 70]);
  assert.deepEqual(display.accounts.map((item) => item.errorCode),
    ["quota_identity_mismatch", "quota_rate_limited"]);
});

test("auth identity changing during two requests makes current unknown and changed slot non-fresh", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "quota-race-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const ambient = path.join(root, "ambient");
  const first = path.join(root, "one");
  const second = path.join(root, "two");
  await writeAuth(ambient, "u1", "w1", "ambient");
  await writeAuth(first, "u1", "w1", "one");
  await writeAuth(second, "u2", "w2", "two");
  const paths = runtimePaths({ CAR_RUNTIME_DIR: path.join(root, "runtime") });
  const config = { ambientCodexHome: ambient, accounts: [
    { id: "account-1", home: first }, { id: "account-2", home: second },
  ] };
  let count = 0;
  const display = await refreshLightweightQuota(config, paths, { request: async (auth) => {
    count += 1;
    if (count === 1) {
      await writeAuth(ambient, "u2", "w2", "changed");
      await writeAuth(first, "new-user", "new-workspace", "changed-slot");
    }
    return { payload: usagePayload(auth.identity.userId, auth.identity.accountId),
      responseBodyBytes: 100, requestCount: 1 };
  } });
  assert.equal(display.currentAccountStatus, "unknown");
  assert.equal(display.currentAccountSlot, null);
  assert.equal(display.accounts[0].errorCode, "quota_identity_changed");
  assert.equal(display.accounts[1].status, "fresh");
  const state = await readState(paths);
  assert.equal(state.desktop.currentAccountId, null);
  assert.equal(state.desktop.currentAccountStatus, "unknown");
  assert.equal(state.desktop.currentAccountSource, "ambient_identity");
});

test("unknown or ambiguous identity clears older ambient identity evidence", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "quota-unknown-state-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const paths = runtimePaths({ CAR_RUNTIME_DIR: root });
  await fs.writeFile(paths.state, JSON.stringify({
    version: 2,
    desktop: {
      currentAccountId: "account-2",
      currentAccountStatus: "confirmed",
      currentAccountSource: "ambient_identity",
      currentAccountObservedAt: "2026-09-08T00:00:02.000Z",
    },
    accounts: [],
  }), { mode: 0o600 });
  for (const currentAccountStatus of ["unknown", "ambiguous"]) {
    await syncQuotaDisplayState(paths, {
      status: "error",
      attemptedAt: "2026-09-08T00:00:03.000Z",
      currentAccountStatus,
      currentAccountSlot: null,
      currentAccountObservedAt: "2026-09-08T00:00:03.000Z",
      accounts: [{ accountSlot: "account-1", status: "error", errorCode: "quota_identity_changed" }],
    });
    const state = await readState(paths);
    assert.equal(state.desktop.currentAccountId, null);
    assert.equal(state.desktop.currentAccountStatus, currentAccountStatus);
    assert.equal(state.desktop.currentAccountSource, "ambient_identity");
    assert.equal(state.desktop.currentAccountObservedAt, "2026-09-08T00:00:03.000Z");
  }
});

test("a completed stale identity refresh cannot override a newer router switch mapping", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "quota-stale-state-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const paths = runtimePaths({ CAR_RUNTIME_DIR: root });
  await fs.writeFile(paths.state, JSON.stringify({
    version: 2,
    desktop: {
      currentAccountId: "account-1",
      currentAccountSource: "ambient_identity",
      currentAccountObservedAt: "2026-09-08T00:00:01.000Z",
    },
    accounts: [],
  }), { mode: 0o600 });
  await fs.writeFile(paths.desktopCurrent, JSON.stringify({
    accountId: "account-2",
    updatedAt: "2026-09-08T00:00:03.000Z",
  }), { mode: 0o600 });
  await syncQuotaDisplayState(paths, {
    status: "fresh",
    attemptedAt: "2026-09-08T00:00:02.000Z",
    currentAccountStatus: "confirmed",
    currentAccountSlot: "account-1",
    currentAccountObservedAt: "2026-09-08T00:00:02.000Z",
    accounts: [{ accountSlot: "account-1", status: "fresh" }],
  });
  const state = await readState(paths);
  assert.equal(state.desktop.currentAccountId, "account-2");
  assert.equal(state.desktop.currentAccountStatus, "mapped");
  assert.equal(state.desktop.currentAccountSource, "desktop_mapping");
  assert.equal(state.desktop.currentAccountObservedAt, "2026-09-08T00:00:03.000Z");
});
