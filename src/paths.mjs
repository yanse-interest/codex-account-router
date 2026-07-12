import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export function expandHome(value) {
  if (typeof value !== "string") return value;
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

export function runtimeRoot(env = process.env) {
  return expandHome(
    env.CAR_RUNTIME_DIR ||
      path.join(os.homedir(), "Library", "Application Support", "CodexAccountRouter"),
  );
}

export function runtimePaths(env = process.env) {
  const root = runtimeRoot(env);
  return {
    root,
    config: path.join(root, "config.json"),
    state: path.join(root, "state.json"),
    routingControl: path.join(root, "routing-control.json"),
    routingEvents: path.join(root, "routing-events.json"),
    desktopCurrent: path.join(root, "desktop-current.json"),
    desktopTransaction: path.join(root, "desktop-auth-transaction.json"),
    compatibilitySmoke: path.join(root, "compatibility-smoke.json"),
    operationLock: path.join(root, "operation.lock"),
    stateLock: path.join(root, "state.lock"),
    configLock: path.join(root, "config.lock"),
    daemonLock: path.join(root, "routerd.lock"),
  };
}

export function appServerLockPath(codexHome) {
  const digest = crypto.createHash("sha256").update(path.resolve(codexHome)).digest("hex").slice(0, 24);
  return path.join(path.resolve(codexHome), `.codex-account-router-app-server-${digest}.lock`);
}

export function defaultCodexBinary() {
  return "/Applications/ChatGPT.app/Contents/Resources/codex";
}

export function defaultChatGPTApp() {
  return "/Applications/ChatGPT.app";
}
