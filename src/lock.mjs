import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { ensureDirectory } from "./io.mjs";

const helper = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "libexec", "lock-holder.py");

export async function acquireProcessLock(lockPath, { waitMs = 0 } = {}) {
  await ensureDirectory(path.dirname(lockPath));
  const deadline = Date.now() + waitMs;
  while (true) {
    const child = spawn("/usr/bin/python3", [helper, lockPath], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    const lineReader = readline.createInterface({ input: child.stdout });
    const firstLine = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("lock_helper_timeout")), 5_000);
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      lineReader.once("line", (line) => {
        clearTimeout(timer);
        resolve(line);
      });
      child.once("exit", (code) => {
        if (code !== null && code !== 0 && code !== 75) {
          clearTimeout(timer);
          reject(new Error("lock_helper_failed"));
        }
      });
    }).catch(async (error) => {
      child.kill("SIGKILL");
      throw error;
    });
    lineReader.close();
    if (firstLine === "locked") {
      let released = false;
      return {
        async release() {
          if (released) return;
          released = true;
          child.stdin.end();
          await new Promise((resolve) => {
            if (child.exitCode !== null) return resolve();
            child.once("exit", resolve);
            setTimeout(() => {
              child.kill("SIGKILL");
              resolve();
            }, 2_000).unref();
          });
        },
      };
    }
    child.stdin.end();
    if (Date.now() >= deadline) throw new Error("operation_locked");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export async function withProcessLock(lockPath, operation, options = {}) {
  const lock = await acquireProcessLock(lockPath, options);
  try {
    return await operation();
  } finally {
    await lock.release();
  }
}

export async function assertLockHelperAvailable() {
  await fs.access(helper, fs.constants.R_OK);
}
