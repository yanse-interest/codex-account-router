import test from "node:test";
import assert from "node:assert/strict";
import { normalizeRateLimits, publicAccountSnapshot } from "../src/rate-limits.mjs";

test("usedPercent is converted to remaining percent and blocking windows use the minimum", () => {
  const result = normalizeRateLimits({
    rateLimitsByLimitId: {
      codex: {
        limitId: "codex",
        primary: { usedPercent: 73, windowDurationMins: 300, resetsAt: 10 },
        secondary: { usedPercent: 98, windowDurationMins: 10080, resetsAt: 20 },
      },
    },
  });
  assert.equal(result.windows[0].remainingPercent, 27);
  assert.equal(result.windows[1].remainingPercent, 2);
  assert.equal(result.effectiveRemainingPercent, 2);
});

test("conflicting compatibility and multi-bucket payload fails closed", () => {
  const result = normalizeRateLimits({
    rateLimits: { primary: { usedPercent: 99 } },
    rateLimitsByLimitId: {
      codex: { primary: { usedPercent: 20 } },
      another_blocking_bucket: { primary: { usedPercent: 40 } },
    },
  });
  assert.equal(result.effectiveRemainingPercent, null);
  assert.equal(result.windows.length, 0);
  assert.equal(result.conflict, true);
});

test("consistent compatibility snapshot keeps all detailed blocking windows", () => {
  const result = normalizeRateLimits({
    rateLimits: { limitId: "codex", primary: { usedPercent: 20 } },
    rateLimitsByLimitId: {
      codex: { primary: { usedPercent: 20 } },
      another_blocking_bucket: { primary: { usedPercent: 98 } },
    },
  });
  assert.equal(result.conflict, false);
  assert.equal(result.effectiveRemainingPercent, 2);
  assert.equal(result.windows.length, 2);
});

test("public account snapshot never persists email or raw auth fields", () => {
  const snapshot = publicAccountSnapshot({
    id: "account-1",
    label: "账号 1",
    reportAccount: true,
    loggedIn: true,
    planType: "plus",
    fetchedAt: "2026-07-10T00:00:00.000Z",
    rateLimitPayload: { rateLimits: { primary: { usedPercent: 1 } } },
    email: "must-not-survive-test-identity",
    accessToken: "must-not-survive",
    errorCode: null,
  });
  const encoded = JSON.stringify(snapshot);
  assert.equal(encoded.includes("must-not-survive"), false);
  assert.equal(snapshot.effectiveRemainingPercent, 99);
});
