import { isFresh } from "./rate-limits.mjs";

export function chooseBestAccount(accounts, staleAfterSeconds, now = Date.now()) {
  return accounts
    .filter((account) => isFresh(account, staleAfterSeconds, now))
    .sort((a, b) => {
      const remaining = b.effectiveRemainingPercent - a.effectiveRemainingPercent;
      return remaining || a.id.localeCompare(b.id);
    })[0] ?? null;
}

export function decideRoute({
  accounts,
  currentAccountId,
  thresholdPercent,
  staleAfterSeconds,
  appRunning,
  now = Date.now(),
}) {
  const fresh = accounts.filter((account) => isFresh(account, staleAfterSeconds, now));
  const current = accounts.find((account) => account.id === currentAccountId) ?? null;
  const best = chooseBestAccount(accounts, staleAfterSeconds, now);

  if (!best) {
    return { action: "hold", reasonCode: "no_fresh_quota", targetAccountId: null };
  }
  if (!currentAccountId) {
    return { action: "hold", reasonCode: "desktop_account_unknown", targetAccountId: best.id };
  }
  if (!current || !isFresh(current, staleAfterSeconds, now)) {
    return { action: "hold", reasonCode: "current_quota_stale", targetAccountId: null };
  }

  const candidates = fresh
    .filter(
      (account) =>
        account.id !== current.id && account.effectiveRemainingPercent > thresholdPercent,
    )
    .sort((a, b) => b.effectiveRemainingPercent - a.effectiveRemainingPercent);

  if (current.effectiveRemainingPercent <= thresholdPercent && !candidates.length) {
    return { action: "stop", reasonCode: "all_accounts_at_or_below_threshold", targetAccountId: null };
  }
  if (current.effectiveRemainingPercent <= thresholdPercent) {
    return {
      action: appRunning ? "prepare_switch" : "switch",
      reasonCode: "current_at_or_below_threshold",
      targetAccountId: candidates[0].id,
    };
  }

  if (
    !appRunning &&
    best.id !== current.id &&
    best.effectiveRemainingPercent > current.effectiveRemainingPercent
  ) {
    return { action: "switch", reasonCode: "startup_choose_strictly_higher", targetAccountId: best.id };
  }

  return {
    action: "stay",
    reasonCode: current.effectiveRemainingPercent > thresholdPercent
      ? "current_above_threshold"
      : "current_tied_at_startup",
    targetAccountId: current.id,
  };
}
