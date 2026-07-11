function validPercent(value) {
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

function appendWindow(windows, errors, limitId, kind, value) {
  if (value === null || value === undefined) return;
  if (typeof value !== "object" || !validPercent(value.usedPercent)) {
    errors.push("invalid_rate_limit_window");
    return;
  }
  const usedPercent = Math.round(value.usedPercent);
  windows.push({
    limitId: limitId || "codex",
    kind,
    usedPercent,
    remainingPercent: 100 - usedPercent,
    windowDurationMins: Number.isFinite(value.windowDurationMins)
      ? value.windowDurationMins
      : null,
    resetsAt: Number.isFinite(value.resetsAt) ? value.resetsAt : null,
  });
}

function appendSnapshot(windows, errors, limitId, snapshot) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    errors.push("invalid_rate_limit_snapshot");
    return;
  }
  appendWindow(windows, errors, snapshot.limitId || limitId, "primary", snapshot.primary);
  appendWindow(windows, errors, snapshot.limitId || limitId, "secondary", snapshot.secondary);
  if (snapshot.individualLimit !== null && snapshot.individualLimit !== undefined) {
    if (
      typeof snapshot.individualLimit !== "object" ||
      !validPercent(snapshot.individualLimit.remainingPercent)
    ) {
      errors.push("invalid_individual_limit");
    } else {
      const remainingPercent = Math.round(snapshot.individualLimit.remainingPercent);
      windows.push({
        limitId: snapshot.limitId || limitId || "codex",
        kind: "individual_limit",
        usedPercent: 100 - remainingPercent,
        remainingPercent,
        windowDurationMins: null,
        resetsAt: Number.isFinite(snapshot.individualLimit.resetsAt)
          ? snapshot.individualLimit.resetsAt
          : null,
      });
    }
  }
}

function canonicalWindow(window, { ignoreLimitId = false } = {}) {
  return JSON.stringify({
    limitId: ignoreLimitId ? null : window.limitId,
    kind: window.kind,
    usedPercent: window.usedPercent,
    remainingPercent: window.remainingPercent,
    windowDurationMins: window.windowDurationMins,
    resetsAt: window.resetsAt,
  });
}

function snapshotsAgree(compatibilityWindows, detailedWindows) {
  if (!compatibilityWindows.length) return true;
  const detailedExact = new Set(detailedWindows.map((window) => canonicalWindow(window)));
  const detailedWithoutId = new Set(
    detailedWindows.map((window) => canonicalWindow(window, { ignoreLimitId: true })),
  );
  return compatibilityWindows.every(
    (window) =>
      detailedExact.has(canonicalWindow(window)) ||
      detailedWithoutId.has(canonicalWindow(window, { ignoreLimitId: true })),
  );
}

export function normalizeRateLimits(payload) {
  const compatibilityWindows = [];
  const detailedWindows = [];
  const compatibilityErrors = [];
  const detailedErrors = [];
  const compatibility = payload?.rateLimits;
  const buckets = payload?.rateLimitsByLimitId;
  const hasCompatibility = compatibility !== null && compatibility !== undefined;
  const hasDetailed =
    buckets !== null &&
    buckets !== undefined &&
    typeof buckets === "object" &&
    !Array.isArray(buckets) &&
    Object.keys(buckets).length > 0;

  if (hasCompatibility) {
    appendSnapshot(
      compatibilityWindows,
      compatibilityErrors,
      compatibility?.limitId || "codex",
      compatibility,
    );
  }
  if (buckets !== null && buckets !== undefined && !hasDetailed) {
    detailedErrors.push("invalid_rate_limits_by_id");
  }
  if (hasDetailed) {
    for (const [limitId, snapshot] of Object.entries(buckets)) {
      appendSnapshot(detailedWindows, detailedErrors, limitId, snapshot);
    }
  }

  const conflict =
    compatibilityErrors.length > 0 ||
    detailedErrors.length > 0 ||
    (hasCompatibility && hasDetailed && !snapshotsAgree(compatibilityWindows, detailedWindows));
  const windows = conflict ? [] : hasDetailed ? detailedWindows : compatibilityWindows;
  const effectiveRemainingPercent = windows.length
    ? Math.min(...windows.map((window) => window.remainingPercent))
    : null;
  return {
    windows,
    effectiveRemainingPercent,
    conflict,
    errorCode: conflict ? "rate_limits_conflict" : null,
  };
}

export function publicAccountSnapshot(probe) {
  const normalized = normalizeRateLimits(probe.rateLimitPayload);
  return {
    id: probe.id,
    label: probe.label,
    reportAccount: probe.reportAccount,
    loggedIn: probe.loggedIn,
    planType: probe.planType,
    fetchedAt: probe.fetchedAt,
    effectiveRemainingPercent: normalized.effectiveRemainingPercent,
    windows: normalized.windows,
    errorCode: normalized.errorCode ?? probe.errorCode,
  };
}

export function isFresh(account, staleAfterSeconds, now = Date.now()) {
  const fetched = Date.parse(account?.fetchedAt ?? "");
  return (
    account?.loggedIn === true &&
    account?.errorCode == null &&
    Number.isFinite(account?.effectiveRemainingPercent) &&
    Number.isFinite(fetched) &&
    now >= fetched &&
    now - fetched <= staleAfterSeconds * 1000
  );
}
