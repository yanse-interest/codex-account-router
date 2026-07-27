import { execFile as execFileCallback, spawn } from "node:child_process";
import readline from "node:readline";
import { promisify } from "node:util";
import { ROUTER_BUILD } from "./build.mjs";
import { acquireProcessLock } from "./lock.mjs";
import { appServerLockPath } from "./paths.mjs";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_LOCK_WAIT_MS = 35_000;
const GRACEFUL_CLOSE_MS = 500;
const TERMINATE_CLOSE_MS = 1_000;
const execFile = promisify(execFileCallback);

function classifyRpcMessage(value) {
  const message = typeof value === "string" ? value.toLowerCase() : "";
  if (/\b401\b|unauthori[sz]ed|authentication/.test(message)) return "unauthorized";
  if (/\b403\b|forbidden/.test(message)) return "forbidden";
  if (/\b429\b|too many requests/.test(message)) return "rate_limited";
  if (/timeout|timed out/.test(message)) return "timeout";
  if (/network|connect|dns|resolve|offline/.test(message)) return "network";
  return "internal";
}

export function probeErrorCode(error) {
  if (error?.rpcCategory === "unauthorized" || error?.rpcCategory === "forbidden") {
    return "reauthentication_required";
  }
  if (error?.rpcCategory === "rate_limited") return "quota_probe_rate_limited";
  if (
    error?.rpcCategory === "network" ||
    error?.rpcCategory === "timeout" ||
    error?.message === "app_server_request_timeout"
  ) {
    return "quota_probe_temporarily_unavailable";
  }
  if (error?.message === "operation_locked") return "app_server_busy";
  return "probe_failed";
}

async function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      resolve(value);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once("exit", onExit);
  });
}

async function processGroupExists(pid) {
  const { stdout } = await execFile("/bin/ps", ["-axo", "pgid="], { encoding: "utf8" });
  return stdout
    .split(/\r?\n/)
    .map((value) => Number.parseInt(value.trim(), 10))
    .some((pgid) => pgid === pid);
}

export class AppServerClient {
  constructor({
    codexBinary,
    codexHome,
    requestTimeoutMs = DEFAULT_TIMEOUT_MS,
    lockWaitMs = DEFAULT_LOCK_WAIT_MS,
    processGroupInspector = null,
    processGroupSignaler = null,
    processGroupTimeoutMs = TERMINATE_CLOSE_MS,
  }) {
    this.codexBinary = codexBinary;
    this.codexHome = codexHome;
    this.requestTimeoutMs = requestTimeoutMs;
    this.lockWaitMs = lockWaitMs;
    this.nextId = 1;
    this.pending = new Map();
    this.notificationWaiters = [];
    this.notificationHistory = [];
    this.child = null;
    this.processLock = null;
    this.processGroupInspector = processGroupInspector ?? processGroupExists;
    this.processGroupSignaler = processGroupSignaler;
    this.processGroupTimeoutMs = processGroupTimeoutMs;
  }

  async start() {
    if (this.child) return;
    this.processLock = await acquireProcessLock(appServerLockPath(this.codexHome), {
      waitMs: this.lockWaitMs,
    });
    try {
      this.child = spawn(this.codexBinary, ["app-server", "--stdio"], {
        env: { ...process.env, CODEX_HOME: this.codexHome },
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
      });
      this.child.stderr.resume();
      readline.createInterface({ input: this.child.stdout }).on("line", (line) => {
        this.#handleLine(line);
      });
      this.child.once("exit", () => this.#rejectAll(new Error("app_server_exited")));
      this.child.once("error", (error) => this.#rejectAll(error));
      await this.request("initialize", {
        clientInfo: {
          name: "codex-account-router",
          title: "Codex Account Router",
          version: ROUTER_BUILD,
        },
        capabilities: { experimentalApi: false },
      });
      this.notify("initialized");
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  request(method, params = {}, timeoutMs = this.requestTimeoutMs) {
    if (!this.child?.stdin?.writable) return Promise.reject(new Error("app_server_not_running"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("app_server_request_timeout"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  notify(method, params = undefined) {
    if (!this.child?.stdin?.writable) throw new Error("app_server_not_running");
    const message = params === undefined ? { method } : { method, params };
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  waitForNotification(method, predicate = () => true, timeoutMs = 600_000) {
    const historicalIndex = this.notificationHistory.findIndex(
      (item) => item.method === method && predicate(item.params),
    );
    if (historicalIndex >= 0) {
      const [item] = this.notificationHistory.splice(historicalIndex, 1);
      return Promise.resolve(item.params);
    }
    return new Promise((resolve, reject) => {
      const waiter = { method, predicate, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        this.notificationWaiters = this.notificationWaiters.filter((item) => item !== waiter);
        reject(new Error("app_server_notification_timeout"));
      }, timeoutMs);
      this.notificationWaiters.push(waiter);
    });
  }

  async close() {
    let closeError = null;
    try {
      if (this.child) {
        const child = this.child;
        this.child = null;
        child.stdin.end();
        if (!(await waitForExit(child, GRACEFUL_CLOSE_MS))) {
          await this.#killProcessGroup(child, "SIGTERM");
          if (!(await waitForExit(child, TERMINATE_CLOSE_MS))) {
            await this.#killProcessGroup(child, "SIGKILL");
            if (!(await waitForExit(child, TERMINATE_CLOSE_MS))) {
              closeError = new Error("app_server_exit_failed");
            }
          }
        }
        if (await this.processGroupInspector(child.pid)) {
          await this.#killProcessGroup(child, "SIGTERM");
          if (!(await this.#waitForProcessGroupExit(child.pid))) {
            await this.#killProcessGroup(child, "SIGKILL");
            if (!(await this.#waitForProcessGroupExit(child.pid))) {
              closeError = new Error("app_server_process_group_residual");
            }
          }
        }
      }
    } catch (error) {
      closeError ??= error;
    } finally {
      if (this.processLock) {
        const lock = this.processLock;
        this.processLock = null;
        try {
          await lock.release();
        } catch (error) {
          closeError ??= error;
        }
      }
    }
    if (closeError) throw closeError;
  }

  async #waitForProcessGroupExit(pid) {
    const deadline = Date.now() + this.processGroupTimeoutMs;
    while (Date.now() < deadline) {
      if (!(await this.processGroupInspector(pid))) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return !(await this.processGroupInspector(pid));
  }

  async #killProcessGroup(child, signal) {
    if (this.processGroupSignaler) {
      await this.processGroupSignaler(child.pid, signal);
      return;
    }
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (error?.code !== "ESRCH") throw error;
    }
  }

  #handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (Object.hasOwn(message, "id")) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) {
        const error = new Error("app_server_request_failed");
        if (["number", "string"].includes(typeof message.error.code)) {
          error.rpcCode = message.error.code;
        }
        error.rpcCategory = classifyRpcMessage(message.error.message);
        pending.reject(error);
      } else pending.resolve(message.result);
      return;
    }
    if (!message.method) return;
    const waiterIndex = this.notificationWaiters.findIndex(
      (item) => item.method === message.method && item.predicate(message.params ?? {}),
    );
    if (waiterIndex >= 0) {
      const [waiter] = this.notificationWaiters.splice(waiterIndex, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message.params ?? {});
    } else if (message.method === "account/login/completed") {
      this.notificationHistory.push({ method: message.method, params: message.params ?? {} });
      if (this.notificationHistory.length > 30) this.notificationHistory.shift();
    }
  }

  #rejectAll(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const waiter of this.notificationWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.notificationWaiters = [];
  }
}

export async function probeAccount(config, account) {
  const fetchedAt = new Date().toISOString();
  const client = new AppServerClient({ codexBinary: config.codexBinary, codexHome: account.home });
  try {
    await client.start();
    const accountResult = await client.request("account/read", { refreshToken: false });
    const publicAccount = accountResult?.account;
    if (!publicAccount) {
      return {
        id: account.id,
        label: account.label,
        reportAccount: Boolean(account.reportAccount),
        loggedIn: false,
        planType: null,
        fetchedAt,
        rateLimitPayload: null,
        errorCode: "not_logged_in",
      };
    }
    if (publicAccount.type !== "chatgpt") {
      return {
        id: account.id,
        label: account.label,
        reportAccount: Boolean(account.reportAccount),
        loggedIn: false,
        planType: null,
        fetchedAt,
        rateLimitPayload: null,
        errorCode: "unsupported_auth_type",
      };
    }
    const rateLimitPayload = await client.request("account/rateLimits/read", {});
    return {
      id: account.id,
      label: account.label,
      reportAccount: Boolean(account.reportAccount),
      loggedIn: true,
      planType: publicAccount.planType ?? "unknown",
      fetchedAt,
      rateLimitPayload,
      errorCode: null,
    };
  } catch (error) {
    return {
      id: account.id,
      label: account.label,
      reportAccount: Boolean(account.reportAccount),
      loggedIn: false,
      planType: null,
      fetchedAt,
      rateLimitPayload: null,
      errorCode: probeErrorCode(error),
    };
  } finally {
    await client.close();
  }
}

function processIsRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

function watchInteractiveParent(
  env,
  cancel,
  {
    parentProcessChecker = processIsRunning,
    parentPollMs = 250,
  } = {},
) {
  const rawPid = env.CAR_INTERACTIVE_PARENT_PID;
  if (!/^[1-9]\d*$/.test(rawPid ?? "")) return () => {};
  const parentPid = Number.parseInt(rawPid, 10);
  if (!Number.isSafeInteger(parentPid) || parentPid === process.pid) return () => {};
  const check = async () => {
    try {
      if (!(await parentProcessChecker(parentPid))) cancel("interactive_parent_exited");
    } catch {
      // A failed liveness check is not proof that the parent exited.
    }
  };
  const timer = setInterval(check, parentPollMs);
  timer.unref();
  void check();
  return () => clearInterval(timer);
}

export async function beginChatGPTLogin(
  config,
  account,
  {
    openBrowser,
    timeoutMs = 600_000,
    env = process.env,
    parentProcessChecker = processIsRunning,
    parentPollMs = 250,
    clientOptions = {},
  },
) {
  const client = new AppServerClient({
    codexBinary: config.codexBinary,
    codexHome: account.home,
    ...clientOptions,
  });
  let cancel;
  const cancelled = new Promise((_, reject) => {
    cancel = (reasonCode) => reject(new Error(reasonCode));
  });
  // Cancellation may arrive while App Server initialization is still pending.
  // Keep that early rejection observed until the login completion race is installed.
  void cancelled.catch(() => {});
  const stopWatchingParent = watchInteractiveParent(env, cancel, {
    parentProcessChecker,
    parentPollMs,
  });
  const cancelForSignal = () => cancel("interactive_login_cancelled");
  process.once("SIGINT", cancelForSignal);
  process.once("SIGTERM", cancelForSignal);
  try {
    await client.start();
    const response = await client.request("account/login/start", {
      type: "chatgpt",
      appBrand: "chatgpt",
      codexStreamlinedLogin: false,
      useHostedLoginSuccessPage: true,
    });
    if (response?.type !== "chatgpt" || !response.authUrl || !response.loginId) {
      throw new Error("unexpected_login_response");
    }
    const completion = client.waitForNotification(
      "account/login/completed",
      (params) => params.loginId === response.loginId || params.loginId === null,
      timeoutMs,
    );
    await openBrowser(response.authUrl);
    const result = await Promise.race([completion, cancelled]);
    if (!result.success) throw new Error("login_failed");
    const accountResult = await client.request("account/read", { refreshToken: false });
    if (accountResult?.account?.type !== "chatgpt") throw new Error("login_not_confirmed");
    return { success: true, planType: accountResult.account.planType ?? "unknown" };
  } finally {
    stopWatchingParent();
    process.off("SIGINT", cancelForSignal);
    process.off("SIGTERM", cancelForSignal);
    await client.close();
  }
}

export async function readAccountIdentity(config, codexHome) {
  const client = new AppServerClient({ codexBinary: config.codexBinary, codexHome });
  try {
    await client.start();
    const result = await client.request("account/read", { refreshToken: false });
    if (result?.account?.type !== "chatgpt") return null;
    const email = typeof result.account.email === "string"
      ? result.account.email.trim().toLowerCase()
      : null;
    if (!email) return null;
    return { email, planType: result.account.planType ?? "unknown" };
  } finally {
    await client.close();
  }
}

export async function verifyDistinctAccounts(config) {
  const identities = await Promise.all(
    config.accounts.map((account) => readAccountIdentity(config, account.home)),
  );
  if (identities.some((identity) => !identity)) throw new Error("identity_unavailable");
  if (identities[0].email === identities[1].email) throw new Error("duplicate_account_identity");
  return {
    distinct: true,
    accounts: config.accounts.map((account, index) => ({
      id: account.id,
      planType: identities[index].planType,
      reportAccount: Boolean(account.reportAccount),
    })),
  };
}
