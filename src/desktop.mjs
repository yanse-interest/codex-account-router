import { execFile as execFileCallback } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { readAccountIdentity } from "./app-server-client.mjs";
import {
  COMPATIBILITY_RENEWAL_PREDECESSOR_BUILDS,
  ROUTER_BUILD,
} from "./build.mjs";
import {
  assertSecureDirectory,
  assertSecureRegularFile,
  copyOpaqueAtomic,
  fsyncDirectory,
  readJson,
  renameDurable,
  stageOpaqueFile,
  unlinkDurable,
  writeJsonAtomic,
} from "./io.mjs";
import { runtimePaths } from "./paths.mjs";

const execFile = promisify(execFileCallback);
const TRANSACTION_VERSION = 1;
const PRECOMMIT_PHASES = new Set([
  "prepared",
  "target_staged",
  "current_slot_synced",
  "ambient_backed_up",
  "target_installed",
  "mapping_updated",
]);

async function commandOutput(command, args) {
  const { stdout } = await execFile(command, args, { encoding: "utf8" });
  return stdout.trim();
}

function accountById(config, accountId) {
  const account = config.accounts.find((item) => item.id === accountId);
  if (!account) throw new Error("unknown_account");
  return account;
}

function identitiesEqual(left, right) {
  return Boolean(left?.email && right?.email && left.email === right.email);
}

async function readUniqueAmbientMatch(config) {
  const [ambient, ...slots] = await Promise.all([
    readAccountIdentity(config, config.ambientCodexHome),
    ...config.accounts.map((account) => readAccountIdentity(config, account.home)),
  ]);
  if (!ambient || slots.some((identity) => !identity)) throw new Error("identity_unavailable");
  const matches = config.accounts.filter((account, index) => identitiesEqual(ambient, slots[index]));
  if (matches.length !== 1) throw new Error("ambient_identity_not_unique");
  return { accountId: matches[0].id, ambient, slots };
}

export async function getInstalledVersions(config) {
  const infoPlist = path.join(config.desktop.appPath, "Contents", "Info.plist");
  const [bundleIdentifier, appVersion, codexVersionOutput] = await Promise.all([
    commandOutput("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", infoPlist]),
    commandOutput("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", infoPlist]),
    commandOutput(config.codexBinary, ["--version"]),
  ]);
  const codexVersion = codexVersionOutput.replace(/^codex-cli\s+/, "");
  return { bundleIdentifier, appVersion, codexVersion, routerBuild: ROUTER_BUILD };
}

export function officialUpdateRenewalEligibility(config, installed) {
  if (installed.bundleIdentifier !== config.desktop.bundleIdentifier) {
    return { eligible: false, reasonCode: "bundle_identifier_changed" };
  }
  if (config.routerBuild !== ROUTER_BUILD) {
    return { eligible: false, reasonCode: "router_build_mismatch" };
  }
  if (!config.desktop.approvedAppVersion ||
      !config.desktop.approvedCodexVersion ||
      !config.desktop.approvedRouterBuild) {
    return { eligible: false, reasonCode: "previous_approval_missing" };
  }
  if (config.desktop.approvedRouterBuild !== ROUTER_BUILD &&
      !COMPATIBILITY_RENEWAL_PREDECESSOR_BUILDS.includes(
        config.desktop.approvedRouterBuild,
      )) {
    return { eligible: false, reasonCode: "approved_router_build_changed" };
  }
  const routerBuildChanged = config.desktop.approvedRouterBuild !== ROUTER_BUILD;
  const appChanged = config.desktop.approvedAppVersion !== installed.appVersion;
  const codexChanged = config.desktop.approvedCodexVersion !== installed.codexVersion;
  if (!routerBuildChanged && !appChanged && !codexChanged) {
    return { eligible: false, reasonCode: "approved_versions_unchanged" };
  }
  return {
    eligible: true,
    reasonCode: routerBuildChanged
      ? appChanged && codexChanged
        ? "router_build_app_and_codex_versions_changed"
        : appChanged
          ? "router_build_and_app_version_changed"
          : codexChanged
            ? "router_build_and_codex_version_changed"
            : "router_build_changed"
      : appChanged && codexChanged
        ? "app_and_codex_versions_changed"
        : appChanged
          ? "app_version_changed"
          : "codex_version_changed",
  };
}

// Retain the original export for callers that adopted the v0.6 API name.
export const appUpdateRenewalEligibility = officialUpdateRenewalEligibility;

async function inspectAppSignature(appPath) {
  await execFile("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath]);
  const { stderr } = await execFile("/usr/bin/codesign", ["-dv", "--verbose=4", appPath], {
    encoding: "utf8",
  });
  const identifier = stderr.match(/^Identifier=(.+)$/m)?.[1]?.trim() || null;
  const teamIdentifier = stderr.match(/^TeamIdentifier=(.+)$/m)?.[1]?.trim() || null;
  return { identifier, teamIdentifier };
}

export async function verifyTrustedAppSignature(
  config,
  { signatureInspector = inspectAppSignature } = {},
) {
  let signature;
  try {
    signature = await signatureInspector(config.desktop.appPath);
  } catch {
    throw new Error("app_signature_invalid");
  }
  if (signature.identifier !== config.desktop.bundleIdentifier) {
    throw new Error("app_signature_identifier_mismatch");
  }
  if (signature.teamIdentifier !== config.desktop.expectedTeamIdentifier) {
    throw new Error("app_signature_team_mismatch");
  }
  return signature;
}

export async function checkCompatibility(
  config,
  { installedVersions = getInstalledVersions } = {},
) {
  try {
    const installed = await installedVersions(config);
    const bundleMatches = installed.bundleIdentifier === config.desktop.bundleIdentifier;
    const buildMatches = config.routerBuild === ROUTER_BUILD;
    const approved =
      bundleMatches &&
      buildMatches &&
      config.desktop.approvedAppVersion === installed.appVersion &&
      config.desktop.approvedCodexVersion === installed.codexVersion &&
      config.desktop.approvedRouterBuild === ROUTER_BUILD;
    const renewal = officialUpdateRenewalEligibility(config, installed);
    return {
      installed,
      bundleMatches,
      buildMatches,
      approved,
      renewalEligible: !approved && renewal.eligible,
      renewalReasonCode: approved ? "already_approved" : renewal.reasonCode,
      reasonCode: !bundleMatches
        ? "bundle_identifier_changed"
        : !buildMatches
          ? "router_build_mismatch"
          : approved
            ? "approved"
            : renewal.eligible
              ? "compatibility_renewal_available"
              : "version_or_build_not_approved",
    };
  } catch {
    return {
      installed: { routerBuild: ROUTER_BUILD },
      bundleMatches: false,
      buildMatches: config.routerBuild === ROUTER_BUILD,
      approved: false,
      renewalEligible: false,
      renewalReasonCode: "version_probe_failed",
      reasonCode: "version_probe_failed",
    };
  }
}

export async function isChatGPTAppRunning(env = process.env) {
  if (env.CAR_TEST_MODE === "1") {
    if (env.CAR_TEST_APP_RUNNING === "true") return true;
    if (env.CAR_TEST_APP_RUNNING === "false") return false;
  }
  try {
    await execFile("/usr/bin/pgrep", ["-x", "ChatGPT"]);
    return true;
  } catch {
    try {
      const output = await commandOutput("/usr/bin/osascript", [
        "-e",
        'application id "com.openai.codex" is running',
      ]);
      if (output === "true") return true;
      if (output === "false") return false;
    } catch {
      // Fail closed below.
    }
    throw new Error("app_activity_unknown");
  }
}

export async function quitChatGPTGracefully(timeoutMs = 30_000) {
  await execFile("/usr/bin/osascript", [
    "-e",
    'tell application id "com.openai.codex" to quit',
  ]);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isChatGPTAppRunning())) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("app_did_not_quit");
}

export async function openChatGPT(
  config,
  {
    env = process.env,
    appRunning = isChatGPTAppRunning,
    opener = () => execFile("/usr/bin/open", [config.desktop.appPath]),
    sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    stableClosedMs = 1_000,
    startupTimeoutMs = 10_000,
    pollIntervalMs = 250,
    maxAttempts = 3,
  } = {},
) {
  const stableChecks = Math.max(1, Math.ceil(stableClosedMs / pollIntervalMs));
  let consecutiveClosedChecks = 0;
  const closedDeadline = Date.now() + startupTimeoutMs;
  while (Date.now() < closedDeadline && consecutiveClosedChecks < stableChecks) {
    if (await appRunning(env)) consecutiveClosedChecks = 0;
    else consecutiveClosedChecks += 1;
    if (consecutiveClosedChecks < stableChecks) await sleep(pollIntervalMs);
  }
  if (consecutiveClosedChecks < stableChecks) throw new Error("app_exit_not_stable");

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    await opener();
    const deadline = Date.now() + startupTimeoutMs;
    while (Date.now() < deadline) {
      if (await appRunning(env)) return { opened: true, attempts: attempt };
      await sleep(pollIntervalMs);
    }
  }
  throw new Error("app_did_not_reopen");
}

export async function openBrowser(url) {
  await execFile("/usr/bin/open", [url]);
}

export async function readDesktopCurrent(env = process.env) {
  const value = await readJson(runtimePaths(env).desktopCurrent, { accountId: null, updatedAt: null });
  if (value?.accountId !== null && typeof value?.accountId !== "string") {
    throw new Error("desktop_mapping_invalid");
  }
  return value;
}

async function writeDesktopCurrent(accountId, env = process.env) {
  await writeJsonAtomic(runtimePaths(env).desktopCurrent, {
    accountId,
    updatedAt: new Date().toISOString(),
  });
}

export async function bindDesktopCurrentByIdentity(config, accountId, { env = process.env } = {}) {
  accountById(config, accountId);
  const match = await readUniqueAmbientMatch(config);
  if (match.accountId !== accountId) throw new Error("identity_mismatch");
  await writeDesktopCurrent(accountId, env);
  const slot = config.accounts.findIndex((account) => account.id === accountId);
  return { accountId, bound: true, planType: match.slots[slot].planType };
}

export async function adoptAmbientAccount(config, accountId, { replace = false, env = process.env } = {}) {
  if (await isChatGPTAppRunning(env)) throw new Error("app_must_be_closed");
  const account = accountById(config, accountId);
  const ambientAuth = path.join(config.ambientCodexHome, "auth.json");
  const accountAuth = path.join(account.home, "auth.json");
  await assertSecureRegularFile(ambientAuth);
  const ambientIdentity = await readAccountIdentity(config, config.ambientCodexHome);
  if (!ambientIdentity) throw new Error("identity_unavailable");
  try {
    await assertSecureRegularFile(accountAuth);
    const accountIdentity = await readAccountIdentity(config, account.home);
    if (!accountIdentity) throw new Error("identity_unavailable");
    if (!identitiesEqual(accountIdentity, ambientIdentity) && !replace) {
      throw new Error("account_auth_already_differs");
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  await copyOpaqueAtomic(ambientAuth, accountAuth);
  await writeDesktopCurrent(accountId, env);
  return { accountId, adopted: true };
}

function transactionPaths(config, txid, currentAccountId) {
  const current = accountById(config, currentAccountId);
  return {
    ambientAuth: path.join(config.ambientCodexHome, "auth.json"),
    targetStage: path.join(config.ambientCodexHome, `.auth.json.${txid}.router-stage`),
    rollback: path.join(config.ambientCodexHome, `.auth.json.${txid}.router-rollback`),
    currentSlotStage: path.join(current.home, `.auth.json.${txid}.router-stage`),
    currentSlotAuth: path.join(current.home, "auth.json"),
  };
}

async function maybeFault(phase, env) {
  if (env.CAR_TEST_MODE === "1" && env.CAR_FAULT_AFTER_PHASE === phase) {
    const error = new Error("simulated_crash");
    error.code = "CAR_SIMULATED_CRASH";
    throw error;
  }
}

async function fileExists(file) {
  try {
    await fs.access(file);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

async function removeExpectedSensitiveFile(file) {
  if (!(await fileExists(file))) return;
  await assertSecureRegularFile(file, "事务临时认证文件");
  await unlinkDurable(file);
}

function validateJournal(config, journal) {
  if (
    journal?.version !== TRANSACTION_VERSION ||
    journal?.routerBuild !== ROUTER_BUILD ||
    typeof journal?.txid !== "string" ||
    !/^[a-f0-9-]{36}$/.test(journal.txid) ||
    typeof journal?.currentAccountId !== "string" ||
    typeof journal?.targetAccountId !== "string" ||
    journal.currentAccountId === journal.targetAccountId ||
    (!PRECOMMIT_PHASES.has(journal.phase) && journal.phase !== "committed")
  ) {
    throw new Error("transaction_journal_invalid");
  }
  accountById(config, journal.currentAccountId);
  accountById(config, journal.targetAccountId);
  const expected = transactionPaths(config, journal.txid, journal.currentAccountId);
  if (JSON.stringify(journal.paths) !== JSON.stringify(expected)) {
    throw new Error("transaction_journal_path_mismatch");
  }
  return expected;
}

async function findTransactionResidue(config) {
  const directories = [config.ambientCodexHome, ...config.accounts.map((account) => account.home)];
  const residue = [];
  for (const directory of directories) {
    await assertSecureDirectory(directory);
    for (const name of await fs.readdir(directory)) {
      if (/^\.auth\.json\..+\.router-(stage|rollback)$/.test(name)) {
        residue.push(path.join(directory, name));
      }
    }
  }
  return residue;
}

export async function recoverDesktopTransaction(
  config,
  { env = process.env, identityReader = readUniqueAmbientMatch } = {},
) {
  const runtime = runtimePaths(env);
  let journal;
  try {
    journal = await readJson(runtime.desktopTransaction);
  } catch (error) {
    if (error?.code !== "ENOENT") throw new Error("transaction_journal_unreadable");
    if ((await findTransactionResidue(config)).length > 0) {
      throw new Error("orphaned_auth_transaction_files");
    }
    return { recovered: false };
  }
  if (await isChatGPTAppRunning(env)) throw new Error("transaction_recovery_requires_closed_app");
  const paths = validateJournal(config, journal);
  if (journal.phase === "committed") {
    if ((await fileExists(paths.targetStage)) || (await fileExists(paths.currentSlotStage))) {
      throw new Error("transaction_recovery_ambiguous");
    }
    await assertSecureRegularFile(paths.ambientAuth);
    const match = await identityReader(config);
    if (match.accountId !== journal.targetAccountId) throw new Error("committed_transaction_identity_mismatch");
    await writeDesktopCurrent(journal.targetAccountId, env);
  } else {
    const rollbackExists = await fileExists(paths.rollback);
    const targetStageExists = await fileExists(paths.targetStage);
    if (["prepared", "target_staged"].includes(journal.phase) && rollbackExists) {
      throw new Error("transaction_recovery_ambiguous");
    }
    if (["ambient_backed_up", "target_installed", "mapping_updated"].includes(journal.phase) && !rollbackExists) {
      throw new Error("transaction_recovery_ambiguous");
    }
    if (["target_staged", "current_slot_synced"].includes(journal.phase) && !targetStageExists) {
      throw new Error("transaction_recovery_ambiguous");
    }
    if (["target_installed", "mapping_updated"].includes(journal.phase) && targetStageExists) {
      throw new Error("transaction_recovery_ambiguous");
    }
    if (rollbackExists) {
      await assertSecureRegularFile(paths.rollback, "事务回滚认证文件");
      if (await fileExists(paths.ambientAuth)) {
        await assertSecureRegularFile(paths.ambientAuth);
        await unlinkDurable(paths.ambientAuth);
      }
      await renameDurable(paths.rollback, paths.ambientAuth);
      await fs.chmod(paths.ambientAuth, 0o600);
      await fsyncDirectory(config.ambientCodexHome);
    } else if (!(await fileExists(paths.ambientAuth))) {
      throw new Error("transaction_recovery_ambiguous");
    }
    await writeDesktopCurrent(journal.currentAccountId, env);
  }
  await removeExpectedSensitiveFile(paths.targetStage);
  await removeExpectedSensitiveFile(paths.currentSlotStage);
  await removeExpectedSensitiveFile(paths.rollback);
  await unlinkDurable(runtime.desktopTransaction);
  if ((await findTransactionResidue(config)).length > 0) {
    throw new Error("orphaned_auth_transaction_files");
  }
  return {
    recovered: true,
    outcome: journal.phase === "committed" ? "committed" : "rolled_back",
    accountId: journal.phase === "committed" ? journal.targetAccountId : journal.currentAccountId,
  };
}

async function writeJournal(file, journal, phase) {
  journal.phase = phase;
  journal.updatedAt = new Date().toISOString();
  await writeJsonAtomic(file, journal);
}

async function readSmokeEvidence(paths) {
  return readJson(paths.compatibilitySmoke, {
    version: 1,
    routerBuild: ROUTER_BUILD,
    installed: null,
    directions: {},
  });
}

async function recordSmokeEvidence(config, fromAccountId, targetAccountId, env) {
  const paths = runtimePaths(env);
  const installed = await getInstalledVersions(config);
  let evidence = await readSmokeEvidence(paths);
  if (
    evidence?.version !== 1 ||
    evidence.routerBuild !== ROUTER_BUILD ||
    JSON.stringify(evidence.installed) !== JSON.stringify(installed)
  ) {
    evidence = { version: 1, routerBuild: ROUTER_BUILD, installed, directions: {} };
  }
  evidence.directions[`${fromAccountId}->${targetAccountId}`] = {
    completedAt: new Date().toISOString(),
  };
  await writeJsonAtomic(paths.compatibilitySmoke, evidence);
}

export async function verifyCompatibilitySmokeEvidence(config, { env = process.env } = {}) {
  const installed = await getInstalledVersions(config);
  const evidence = await readSmokeEvidence(runtimePaths(env));
  const [first, second] = config.accounts.map((account) => account.id);
  const ok =
    evidence?.version === 1 &&
    evidence.routerBuild === ROUTER_BUILD &&
    JSON.stringify(evidence.installed) === JSON.stringify(installed) &&
    Boolean(evidence.directions?.[`${first}->${second}`]?.completedAt) &&
    Boolean(evidence.directions?.[`${second}->${first}`]?.completedAt);
  if (!ok) throw new Error("bidirectional_smoke_required_for_build");
  return { installed, routerBuild: ROUTER_BUILD, bidirectionalSmoke: true };
}

export async function renewCompatibilityForAppUpdate(
  config,
  {
    env = process.env,
    compatibilityChecker = checkCompatibility,
    signatureVerifier = verifyTrustedAppSignature,
    appRunning = isChatGPTAppRunning,
    quitApp = quitChatGPTGracefully,
    quitRunningApp = false,
    desktopReader = readDesktopCurrent,
    switcher = switchDesktopAccount,
    smokeVerifier = verifyCompatibilitySmokeEvidence,
  } = {},
) {
  const compatibility = await compatibilityChecker(config);
  if (!compatibility.renewalEligible) {
    throw new Error("compatibility_renewal_not_eligible");
  }
  await signatureVerifier(config);
  if (await appRunning(env)) {
    if (!quitRunningApp) throw new Error("app_must_be_closed_for_compatibility_renewal");
    await quitApp();
    if (await appRunning(env)) throw new Error("app_must_be_closed_for_compatibility_renewal");
  }

  const current = await desktopReader(env);
  if (!current?.accountId) throw new Error("desktop_account_unknown");
  const original = accountById(config, current.accountId);
  const target = config.accounts.find((account) => account.id !== original.id);
  if (!target) throw new Error("unknown_account");

  const ensureOriginalAccount = async () => {
    try {
      if ((await desktopReader(env))?.accountId === original.id) return;
    } catch {
      // Attempt the authenticated return below when mapping readback is unavailable.
    }
    try {
      await switcher(config, original.id, {
        env,
        requireApprovedVersion: false,
        smokeTest: true,
      });
      if ((await desktopReader(env))?.accountId !== original.id) {
        throw new Error("original_account_not_confirmed");
      }
    } catch {
      throw new Error("compatibility_renewal_return_failed");
    }
  };

  try {
    await switcher(config, target.id, {
      env,
      requireApprovedVersion: false,
      smokeTest: true,
    });
    await switcher(config, original.id, {
      env,
      requireApprovedVersion: false,
      smokeTest: true,
    });
    await ensureOriginalAccount();
  } catch (error) {
    await ensureOriginalAccount();
    throw error;
  }

  const smoke = await smokeVerifier(config, { env });
  config.desktop.approvedAppVersion = smoke.installed.appVersion;
  config.desktop.approvedCodexVersion = smoke.installed.codexVersion;
  config.desktop.approvedRouterBuild = ROUTER_BUILD;
  config.desktop.autoSwitchWhenSafe = false;
  return {
    approved: true,
    renewed: true,
    originalAccountId: original.id,
    appVersion: smoke.installed.appVersion,
    codexVersion: smoke.installed.codexVersion,
    routerBuild: ROUTER_BUILD,
    autoSwitchWhenSafe: false,
  };
}

export async function switchDesktopAccount(
  config,
  targetAccountId,
  {
    env = process.env,
    requireApprovedVersion = true,
    smokeTest = false,
    identityReader = readUniqueAmbientMatch,
    compatibilityChecker = checkCompatibility,
  } = {},
) {
  if (await isChatGPTAppRunning(env)) throw new Error("app_must_be_closed");
  await recoverDesktopTransaction(config, { env, identityReader });
  const compatibility = await compatibilityChecker(config);
  if (!compatibility.bundleMatches) throw new Error("incompatible_app_bundle");
  if (!compatibility.buildMatches) throw new Error("router_build_mismatch");
  if (requireApprovedVersion && !compatibility.approved) throw new Error("version_not_approved");

  const target = accountById(config, targetAccountId);
  const targetAuth = path.join(target.home, "auth.json");
  await assertSecureRegularFile(targetAuth);
  const desktopCurrent = await readDesktopCurrent(env);
  if (!desktopCurrent.accountId) throw new Error("desktop_account_unknown");
  const current = accountById(config, desktopCurrent.accountId);
  const ambientAuth = path.join(config.ambientCodexHome, "auth.json");
  await assertSecureRegularFile(ambientAuth);

  const preflight = await identityReader(config);
  if (preflight.accountId !== current.id) throw new Error("desktop_mapping_stale");
  if (desktopCurrent.accountId === targetAccountId) {
    return { switched: false, accountId: targetAccountId, reasonCode: "already_selected" };
  }

  const txid = crypto.randomUUID();
  const paths = transactionPaths(config, txid, current.id);
  const journal = {
    version: TRANSACTION_VERSION,
    routerBuild: ROUTER_BUILD,
    txid,
    phase: "prepared",
    currentAccountId: current.id,
    targetAccountId,
    paths,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const journalFile = runtimePaths(env).desktopTransaction;
  await writeJsonAtomic(journalFile, journal);
  try {
    await maybeFault("prepared", env);
    await stageOpaqueFile(targetAuth, paths.targetStage);
    await writeJournal(journalFile, journal, "target_staged");
    await maybeFault("target_staged", env);

    await stageOpaqueFile(ambientAuth, paths.currentSlotStage);
    await renameDurable(paths.currentSlotStage, paths.currentSlotAuth);
    await writeJournal(journalFile, journal, "current_slot_synced");
    await maybeFault("current_slot_synced", env);

    await renameDurable(ambientAuth, paths.rollback);
    await writeJournal(journalFile, journal, "ambient_backed_up");
    await maybeFault("ambient_backed_up", env);

    await renameDurable(paths.targetStage, ambientAuth);
    await fs.chmod(ambientAuth, 0o600);
    await fsyncDirectory(config.ambientCodexHome);
    await writeJournal(journalFile, journal, "target_installed");
    await maybeFault("target_installed", env);

    const installedMatch = await identityReader(config);
    if (installedMatch.accountId !== targetAccountId) throw new Error("auth_copy_verification_failed");
    await writeDesktopCurrent(targetAccountId, env);
    await writeJournal(journalFile, journal, "mapping_updated");
    await maybeFault("mapping_updated", env);

    await writeJournal(journalFile, journal, "committed");
    await maybeFault("committed", env);
    await removeExpectedSensitiveFile(paths.rollback);
    await unlinkDurable(journalFile);
    if (smokeTest) await recordSmokeEvidence(config, current.id, targetAccountId, env);
    return {
      switched: true,
      fromAccountId: current.id,
      accountId: targetAccountId,
      reasonCode: "switched",
      smokeRecorded: smokeTest,
    };
  } catch (error) {
    if (error?.code === "CAR_SIMULATED_CRASH") throw error;
    try {
      await recoverDesktopTransaction(config, { env, identityReader });
    } catch {
      throw new Error("transaction_recovery_failed");
    }
    throw error;
  }
}
