import assert from "node:assert/strict";
import test from "node:test";
import { openChatGPT } from "../src/desktop.mjs";

const config = { desktop: { appPath: "/Applications/ChatGPT.app" } };

test("reopen waits for a stable closed boundary and confirms first launch", async () => {
  const states = [true, false, false, false, true];
  let opens = 0;
  const result = await openChatGPT(config, {
    appRunning: async () => states.shift() ?? true,
    opener: async () => {
      opens += 1;
    },
    sleep: async () => {},
    stableClosedMs: 3,
    pollIntervalMs: 1,
    startupTimeoutMs: 20,
  });

  assert.deepEqual(result, { opened: true, attempts: 1 });
  assert.equal(opens, 1);
});

test("reopen retries when LaunchServices swallows the first open request", async () => {
  let opens = 0;
  let pollsAfterOpen = 0;
  const result = await openChatGPT(config, {
    appRunning: async () => {
      if (opens === 0) return false;
      pollsAfterOpen += 1;
      return opens === 2 && pollsAfterOpen >= 3;
    },
    opener: async () => {
      opens += 1;
      pollsAfterOpen = 0;
    },
    sleep: async () => {},
    stableClosedMs: 1,
    pollIntervalMs: 1,
    startupTimeoutMs: 3,
    maxAttempts: 3,
  });

  assert.deepEqual(result, { opened: true, attempts: 2 });
  assert.equal(opens, 2);
});

test("reopen fails closed after bounded launch attempts", async () => {
  let opens = 0;
  await assert.rejects(
    openChatGPT(config, {
      appRunning: async () => false,
      opener: async () => {
        opens += 1;
      },
      sleep: async () => {},
      stableClosedMs: 1,
      pollIntervalMs: 1,
      startupTimeoutMs: 2,
      maxAttempts: 2,
    }),
    /app_did_not_reopen/,
  );
  assert.equal(opens, 2);
});
