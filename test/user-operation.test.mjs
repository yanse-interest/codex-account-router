import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireProcessLock } from "../src/lock.mjs";
import { runtimePaths } from "../src/paths.mjs";
import { withUserOperationLock } from "../src/user-operation.mjs";

test("a user operation waits for a transient operation lock", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "car-user-operation-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const env = { ...process.env, CAR_RUNTIME_DIR: root };
  const held = await acquireProcessLock(runtimePaths(env).operationLock);
  const release = new Promise((resolve) => {
    setTimeout(async () => {
      await held.release();
      resolve();
    }, 75);
  });

  const result = await withUserOperationLock(async () => "ran", env);
  await release;
  assert.equal(result, "ran");
});
