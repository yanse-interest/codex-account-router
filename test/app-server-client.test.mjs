import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AppServerClient,
  beginChatGPTLogin,
  probeErrorCode,
} from "../src/app-server-client.mjs";

const codexBinary = "/Applications/ChatGPT.app/Contents/Resources/codex";

test("quota probe errors expose only actionable safe categories", () => {
  assert.equal(probeErrorCode({ rpcCategory: "unauthorized" }), "reauthentication_required");
  assert.equal(probeErrorCode({ rpcCategory: "forbidden" }), "reauthentication_required");
  assert.equal(probeErrorCode({ rpcCategory: "rate_limited" }), "quota_probe_rate_limited");
  assert.equal(
    probeErrorCode({ rpcCategory: "network" }),
    "quota_probe_temporarily_unavailable",
  );
  assert.equal(
    probeErrorCode({ message: "app_server_request_timeout" }),
    "quota_probe_temporarily_unavailable",
  );
  assert.equal(probeErrorCode({ message: "operation_locked" }), "app_server_busy");
  assert.equal(
    probeErrorCode({
      message: "app_server_request_failed",
      rpcCode: -32603,
      sensitiveDetail: "must-not-leak",
    }),
    "probe_failed",
  );
});

test("current bundled app-server accepts initialize and account/read", async (t) => {
  try {
    await fs.access(codexBinary, fs.constants.X_OK);
  } catch {
    t.skip("bundled codex binary unavailable");
    return;
  }
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-app-server-"));
  const client = new AppServerClient({
    codexBinary,
    codexHome: home,
    requestTimeoutMs: 10_000,
    processGroupInspector: async () => false,
  });
  let childPid;
  try {
    await client.start();
    childPid = client.child.pid;
    const response = await client.request("account/read", { refreshToken: false });
    assert.equal(response.requiresOpenaiAuth, true);
    assert.equal(response.account, null);
  } finally {
    await client.close();
    assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("App Server sessions for the same CODEX_HOME cannot overlap", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-app-server-lock-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const fake = path.join(root, "fake-app-server.sh");
  await fs.writeFile(fake, [
    "#!/bin/sh",
    "while IFS= read -r line; do",
    "  case \"$line\" in",
    "    *'\"id\":1'*) printf '%s\\n' '{\"id\":1,\"result\":{}}' ;;",
    "  esac",
    "done",
  ].join("\n"), { mode: 0o700 });
  await fs.chmod(fake, 0o700);
  const home = path.join(root, "home");
  await fs.mkdir(home, { mode: 0o700 });
  const first = new AppServerClient({
    codexBinary: fake,
    codexHome: home,
    processGroupInspector: async () => false,
  });
  const second = new AppServerClient({
    codexBinary: fake,
    codexHome: home,
    lockWaitMs: 0,
    processGroupInspector: async () => false,
  });
  await first.start();
  await assert.rejects(second.start(), /operation_locked/);
  await first.close();
  await second.start();
  await second.close();
});

test("a same-home App Server session waits for a transient holder", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-app-server-wait-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const fake = path.join(root, "fake-app-server.sh");
  await fs.writeFile(fake, [
    "#!/bin/sh",
    "while IFS= read -r line; do",
    "  case \"$line\" in",
    "    *'\"id\":1'*) printf '%s\\n' '{\"id\":1,\"result\":{}}' ;;",
    "  esac",
    "done",
  ].join("\n"), { mode: 0o700 });
  await fs.chmod(fake, 0o700);
  const home = path.join(root, "home");
  await fs.mkdir(home, { mode: 0o700 });
  const first = new AppServerClient({
    codexBinary: fake,
    codexHome: home,
    processGroupInspector: async () => false,
  });
  const second = new AppServerClient({
    codexBinary: fake,
    codexHome: home,
    lockWaitMs: 1_000,
    processGroupInspector: async () => false,
  });
  await first.start();
  const secondStarted = second.start();
  await new Promise((resolve) => setTimeout(resolve, 75));
  await first.close();
  await secondStarted;
  await second.close();
});

test("interactive login releases its App Server lock when the menu parent exits", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-login-parent-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const fake = path.join(root, "fake-app-server.sh");
  await fs.writeFile(fake, [
    "#!/bin/sh",
    "while IFS= read -r line; do",
    "  case \"$line\" in",
    "    *'\"id\":1'*) printf '%s\\n' '{\"id\":1,\"result\":{}}' ;;",
    "    *'\"id\":2'*) printf '%s\\n' '{\"id\":2,\"result\":{\"type\":\"chatgpt\",\"authUrl\":\"https://example.invalid/login\",\"loginId\":\"pending-login\"}}' ;;",
    "  esac",
    "done",
  ].join("\n"), { mode: 0o700 });
  await fs.chmod(fake, 0o700);
  const home = path.join(root, "account-1");
  await fs.mkdir(home, { mode: 0o700 });
  const config = { codexBinary: fake };
  const account = { home };

  await assert.rejects(
    beginChatGPTLogin(config, account, {
      openBrowser: async () => {},
      timeoutMs: 10_000,
      env: { ...process.env, CAR_INTERACTIVE_PARENT_PID: "4242" },
      parentProcessChecker: async () => false,
      parentPollMs: 5,
      clientOptions: { processGroupInspector: async () => false },
    }),
    /interactive_parent_exited/,
  );

  const after = new AppServerClient({
    codexBinary: fake,
    codexHome: home,
    lockWaitMs: 0,
    processGroupInspector: async () => false,
  });
  await after.start();
  await after.close();
});

test("close terminates a detected residual process group before releasing the home lock", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-app-server-group-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const fake = path.join(root, "fake-app-server.sh");
  await fs.writeFile(fake, [
    "#!/bin/sh",
    "while IFS= read -r line; do",
    "  case \"$line\" in",
    "    *'\"id\":1'*) printf '%s\\n' '{\"id\":1,\"result\":{}}' ;;",
    "  esac",
    "done",
  ].join("\n"), { mode: 0o700 });
  await fs.chmod(fake, 0o700);
  const home = path.join(root, "home");
  await fs.mkdir(home, { mode: 0o700 });
  let inspectCount = 0;
  const signals = [];
  const client = new AppServerClient({
    codexBinary: fake,
    codexHome: home,
    processGroupInspector: async () => inspectCount++ === 0,
    processGroupSignaler: async (_pid, signal) => signals.push(signal),
    processGroupTimeoutMs: 100,
  });
  await client.start();
  await client.close();
  assert.deepEqual(signals, ["SIGTERM"]);
  const after = new AppServerClient({
    codexBinary: fake,
    codexHome: home,
    processGroupInspector: async () => false,
  });
  await after.start();
  await after.close();
});
