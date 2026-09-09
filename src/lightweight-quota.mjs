import https from "node:https";
import path from "node:path";
import { openSecureRegularFile, safeErrorCode } from "./io.mjs";
import { syncQuotaDisplayState } from "./state.mjs";

export const QUOTA_ENDPOINT = "https://chatgpt.com/backend-api/wham/usage";
export const QUOTA_TIMEOUT_MS = 8_000;
export const QUOTA_MAX_BODY_BYTES = 32 * 1024;

const KNOWN_ERRORS = new Set([
  "quota_auth_unavailable", "quota_auth_invalid", "quota_identity_unavailable",
  "quota_reauthentication_required", "quota_rate_limited", "quota_http_error",
  "quota_request_timeout", "quota_response_invalid", "quota_response_too_large",
  "quota_identity_mismatch", "quota_identity_changed",
]);

function validPercent(value) {
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

function decodeJwtPayload(value) {
  if (typeof value !== "string") return null;
  const parts = value.split(".");
  if (parts.length !== 3) return null;
  try {
    const decoded = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return decoded && typeof decoded === "object" && !Array.isArray(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function authIdentity(auth) {
  const tokenClaims = decodeJwtPayload(auth?.tokens?.id_token) ??
    decodeJwtPayload(auth?.tokens?.access_token);
  const namespace = tokenClaims?.["https://api.openai.com/auth"];
  const userId = namespace?.chatgpt_user_id;
  const accountId = auth?.tokens?.account_id;
  if (typeof userId !== "string" || !userId || typeof accountId !== "string" || !accountId) return null;
  return { userId, accountId };
}

function sameIdentity(left, right) {
  return Boolean(left && right && left.userId === right.userId && left.accountId === right.accountId);
}

export async function readQuotaAuth(codexHome) {
  const opened = await openSecureRegularFile(path.join(codexHome, "auth.json"), "Codex 认证文件");
  try {
    const auth = JSON.parse(await opened.handle.readFile("utf8"));
    const accessToken = auth?.tokens?.access_token;
    const accountId = auth?.tokens?.account_id;
    const identity = authIdentity(auth);
    if (auth?.auth_mode !== "chatgpt" || !accessToken || !accountId) {
      throw new Error("quota_auth_unavailable");
    }
    if (!identity) throw new Error("quota_identity_unavailable");
    return { accessToken, accountId, identity };
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error("quota_auth_invalid");
    throw error;
  } finally {
    await opened.handle.close();
  }
}

function normalizeWindow(value, kind, limitId) {
  if (value === null || value === undefined) return null;
  if (!value || typeof value !== "object" || !validPercent(value.used_percent)) {
    throw new Error("quota_response_invalid");
  }
  const usedPercent = Math.round(value.used_percent);
  return {
    limitId, kind, usedPercent, remainingPercent: 100 - usedPercent,
    windowDurationMins: Number.isFinite(value.limit_window_seconds)
      ? value.limit_window_seconds / 60 : null,
    resetsAt: Number.isFinite(value.reset_at) ? value.reset_at : null,
  };
}

function appendRateLimit(windows, rateLimit, limitId) {
  if (!rateLimit || typeof rateLimit !== "object" || Array.isArray(rateLimit)) {
    throw new Error("quota_response_invalid");
  }
  for (const [field, kind] of [["primary_window", "primary"], ["secondary_window", "secondary"]]) {
    const window = normalizeWindow(rateLimit[field], kind, limitId);
    if (window) windows.push(window);
  }
}

export function normalizeQuotaUsage(payload) {
  const windows = [];
  appendRateLimit(windows, payload?.rate_limit, "codex");
  const additional = payload?.additional_rate_limits;
  if (additional !== null && additional !== undefined) {
    if (!Array.isArray(additional)) throw new Error("quota_response_invalid");
    for (const [index, entry] of additional.entries()) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new Error("quota_response_invalid");
      }
      const rawId = entry.limit_name ?? entry.metered_feature;
      const limitId = `additional:${typeof rawId === "string" && rawId ? rawId : index + 1}`;
      appendRateLimit(windows, entry.rate_limit, limitId);
    }
  }
  const primaryWindows = windows.filter((window) => window.limitId === "codex");
  if (primaryWindows.length === 0) throw new Error("quota_response_invalid");
  return {
    planType: typeof payload.plan_type === "string" ? payload.plan_type : "unknown",
    effectiveRemainingPercent: Math.min(...primaryWindows.map((window) => window.remainingPercent)),
    windows,
  };
}

export function requestQuotaUsage({ accessToken, accountId, endpoint = QUOTA_ENDPOINT,
  timeoutMs = QUOTA_TIMEOUT_MS, maxBodyBytes = QUOTA_MAX_BODY_BYTES,
  requestImpl = https.request } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let request;
    let deadline;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (error) reject(error); else resolve(value);
    };
    deadline = setTimeout(() => {
      const error = new Error("quota_request_timeout");
      finish(error);
      request?.destroy(error);
    }, timeoutMs);
    try {
      request = requestImpl(endpoint, {
        method: "GET", agent: false,
        headers: {
          Accept: "application/json", Authorization: `Bearer ${accessToken}`,
          "ChatGPT-Account-Id": accountId, Connection: "close",
          "User-Agent": "codex-account-router/lightweight-quota",
        },
      }, (response) => {
        const contentLength = Number.parseInt(response.headers?.["content-length"] ?? "", 10);
        if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
          const error = new Error("quota_response_too_large");
          error.responseBodyBytes = 0;
          response.destroy(); finish(error); return;
        }
        const chunks = [];
        let responseBodyBytes = 0;
        response.on("data", (chunk) => {
          responseBodyBytes += chunk.length;
          if (responseBodyBytes > maxBodyBytes) {
            const error = new Error("quota_response_too_large");
            error.responseBodyBytes = responseBodyBytes;
            response.destroy(); finish(error); return;
          }
          chunks.push(chunk);
        });
        response.on("error", (error) => finish(error));
        response.on("end", () => {
          if (settled) return;
          if (response.statusCode === 401 || response.statusCode === 403) {
            const error = new Error("quota_reauthentication_required");
            error.responseBodyBytes = responseBodyBytes;
            finish(error); return;
          }
          if (response.statusCode === 429) {
            const error = new Error("quota_rate_limited"); error.responseBodyBytes = responseBodyBytes;
            finish(error); return;
          }
          if (response.statusCode !== 200) {
            const error = new Error("quota_http_error"); error.responseBodyBytes = responseBodyBytes;
            finish(error); return;
          }
          try {
            const payload = JSON.parse(Buffer.concat(chunks, responseBodyBytes).toString("utf8"));
            finish(null, { payload, responseBodyBytes, requestCount: 1 });
          } catch { finish(new Error("quota_response_invalid")); }
        });
      });
      request.once("error", (error) => finish(error));
      request.end();
    } catch (error) { finish(error); }
  });
}

function publicError(error) {
  const candidate = safeErrorCode(error);
  return KNOWN_ERRORS.has(candidate) ? candidate : "quota_network_error";
}

export function confirmCurrentAccountSlot(ambientIdentity, accountIdentities) {
  if (!ambientIdentity) return { status: "unknown", accountSlot: null };
  const matches = accountIdentities
    .filter((entry) => sameIdentity(ambientIdentity, entry.identity))
    .map((entry) => entry.accountSlot);
  return matches.length === 1
    ? { status: "confirmed", accountSlot: matches[0] }
    : { status: matches.length > 1 ? "ambiguous" : "unknown", accountSlot: null };
}

function responseMatchesIdentity(payload, identity) {
  return payload?.account_id === identity?.accountId && payload?.user_id === identity?.userId;
}

export async function refreshLightweightQuota(config, paths, {
  now = () => new Date(), request = requestQuotaUsage,
} = {}) {
  const attemptedAt = now().toISOString();
  const accountAuth = await Promise.all(config.accounts.map(async (account) => {
    try { return { accountSlot: account.id, auth: await readQuotaAuth(account.home), errorCode: null }; }
    catch (error) { return { accountSlot: account.id, auth: null, errorCode: publicError(error) }; }
  }));
  let ambientAuthBefore = null;
  try { ambientAuthBefore = await readQuotaAuth(config.ambientCodexHome); } catch {}
  const accountIdentitiesBefore = accountAuth.filter((entry) => entry.auth).map((entry) => ({
    accountSlot: entry.accountSlot, identity: entry.auth.identity,
  }));
  const currentBefore = confirmCurrentAccountSlot(ambientAuthBefore?.identity, accountIdentitiesBefore);
  const results = [];
  for (const entry of accountAuth) {
    if (!entry.auth) {
      results.push({ accountSlot: entry.accountSlot, status: "error", errorCode: entry.errorCode });
      continue;
    }
    let responseBodyBytes = 0;
    try {
      const requestAuth = currentBefore.status === "confirmed" &&
          currentBefore.accountSlot === entry.accountSlot ? ambientAuthBefore : entry.auth;
      const response = await request(requestAuth);
      responseBodyBytes = response.responseBodyBytes;
      if (!responseMatchesIdentity(response.payload, requestAuth.identity)) {
        throw new Error("quota_identity_mismatch");
      }
      results.push({
        accountSlot: entry.accountSlot, status: "fresh", attemptedAt,
        fetchedAt: now().toISOString(),
        ...normalizeQuotaUsage(response.payload), requestCount: response.requestCount,
        responseBodyBytes: response.responseBodyBytes, trafficScope: "response_body_only",
        errorCode: null,
      });
    } catch (error) {
      results.push({
        accountSlot: entry.accountSlot, status: "error", attemptedAt,
        requestCount: 1, responseBodyBytes: error.responseBodyBytes ?? responseBodyBytes,
        trafficScope: "response_body_only", errorCode: publicError(error),
      });
    }
  }
  const accountIdentitiesAfter = await Promise.all(config.accounts.map(async (account) => {
    try { return { accountSlot: account.id, identity: (await readQuotaAuth(account.home)).identity }; }
    catch { return { accountSlot: account.id, identity: null }; }
  }));
  for (const result of results) {
    const before = accountAuth.find((entry) => entry.accountSlot === result.accountSlot)?.auth?.identity;
    const after = accountIdentitiesAfter.find((entry) => entry.accountSlot === result.accountSlot)?.identity;
    if (result.status === "fresh" && !sameIdentity(before, after)) {
      Object.assign(result, { status: "error", errorCode: "quota_identity_changed" });
      delete result.fetchedAt;
      delete result.planType;
      delete result.effectiveRemainingPercent;
      delete result.windows;
    }
  }
  let ambientIdentityAfter = null;
  try { ambientIdentityAfter = (await readQuotaAuth(config.ambientCodexHome)).identity; } catch {}
  const ambientStable = sameIdentity(ambientAuthBefore?.identity, ambientIdentityAfter);
  const current = confirmCurrentAccountSlot(ambientStable ? ambientIdentityAfter : null, accountIdentitiesAfter);
  const currentAccountObservedAt = now().toISOString();
  const requestCount = results.reduce((sum, item) => sum + (item.requestCount ?? 0), 0);
  const responseBodyBytes = results.reduce((sum, item) => sum + (item.responseBodyBytes ?? 0), 0);
  const freshCount = results.filter((item) => item.status === "fresh").length;
  const quotaDisplay = await syncQuotaDisplayState(paths, {
    status: freshCount === results.length ? "fresh" : freshCount > 0 ? "partial" : "error",
    attemptedAt, currentAccountStatus: current.status, currentAccountSlot: current.accountSlot,
    currentAccountObservedAt,
    accounts: results, requestCount, responseBodyBytes, trafficScope: "response_body_only",
  });
  if (freshCount === 0) throw new Error("quota_refresh_failed");
  return quotaDisplay;
}
