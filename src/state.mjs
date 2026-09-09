import crypto from "node:crypto";
import { readJson, writeJsonAtomic } from "./io.mjs";
import { withProcessLock } from "./lock.mjs";

const EVENT_LIMIT = 200;

function defaultControl() {
  return {
    version: 1,
    monitors: {},
    activeNotification: null,
    lastNotification: null,
    lastRouteSignature: null,
  };
}

function defaultEvents() {
  return { version: 1, events: [] };
}

function defaultQuotaDisplay() {
  return {
    status: "unavailable",
    attemptedAt: null,
    currentAccountStatus: "unknown",
    currentAccountSlot: null,
    currentAccountObservedAt: null,
    accounts: [],
    requestCount: null,
    responseBodyBytes: null,
    trafficScope: "response_body_only",
    errorCode: null,
  };
}

function observedAtMillis(desktop) {
  const value = Date.parse(desktop?.currentAccountObservedAt ?? "");
  return Number.isFinite(value) ? value : null;
}

function mergeDesktopIdentity(previous = {}, incoming = {}) {
  const previousObservedAt = observedAtMillis(previous);
  const incomingObservedAt = observedAtMillis(incoming);
  const keepPrevious = previousObservedAt !== null && (
    incomingObservedAt === null ||
    previousObservedAt > incomingObservedAt ||
    (previousObservedAt === incomingObservedAt &&
      previous.currentAccountId !== incoming.currentAccountId)
  );
  const identity = keepPrevious ? previous : incoming;
  return {
    ...previous,
    ...incoming,
    currentAccountId: identity.currentAccountId ?? null,
    currentAccountStatus: identity.currentAccountStatus ?? null,
    currentAccountSource: identity.currentAccountSource ?? null,
    currentAccountObservedAt: identity.currentAccountObservedAt ?? null,
  };
}

function accountSlot(accounts, accountId) {
  const index = accounts.findIndex((account) => account.id === accountId);
  return index >= 0 ? `slot-${index + 1}` : null;
}

function effectiveWindowKey(account) {
  if (!Number.isFinite(account?.effectiveRemainingPercent)) return null;
  const blocking = (account.windows ?? [])
    .filter((window) => window.remainingPercent === account.effectiveRemainingPercent)
    .map((window) => ({
      kind: window.kind ?? null,
      windowDurationMins: window.windowDurationMins ?? null,
      resetsAt: window.resetsAt ?? null,
      limitIdDigest: crypto.createHash("sha256")
        .update(String(window.limitId ?? "codex"))
        .digest("hex")
        .slice(0, 12),
    }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return crypto.createHash("sha256")
    .update(JSON.stringify(blocking))
    .digest("hex")
    .slice(0, 20);
}

function appendEvent(events, event) {
  events.events.push(event);
  if (events.events.length > EVENT_LIMIT) {
    events.events.splice(0, events.events.length - EVENT_LIMIT);
  }
}

function accountIdForSlot(accounts, slot) {
  const match = /^slot-(\d+)$/.exec(slot ?? "");
  return match ? accounts[Number(match[1]) - 1]?.id ?? null : null;
}

function publicNotification(control, accounts = []) {
  if (control.activeNotification) {
    const notification = structuredClone(control.activeNotification);
    notification.lowAccountId = accountIdForSlot(accounts, notification.lowSlot);
    notification.targetAccountId = accountIdForSlot(accounts, notification.targetSlot);
    delete notification.lowSlot;
    delete notification.targetSlot;
    return notification;
  }
  return {
    status: "monitoring",
    id: null,
    lowAccountId: null,
    targetAccountId: null,
    lowRemainingPercent: null,
    targetRemainingPercent: null,
    createdAt: null,
    deliveredAt: null,
    actionAt: null,
  };
}

function routeSignature(accounts, state) {
  return JSON.stringify({
    action: state.route?.action ?? "hold",
    reasonCode: state.route?.reasonCode ?? "unknown",
    currentSlot: accountSlot(accounts, state.desktop?.currentAccountId),
    targetSlot: accountSlot(accounts, state.route?.targetAccountId),
  });
}

function updateRouteEvent(control, events, state, now) {
  const signature = routeSignature(state.accounts, state);
  if (signature === control.lastRouteSignature) return;
  const value = JSON.parse(signature);
  appendEvent(events, { at: now, type: "route_transition", ...value });
  control.lastRouteSignature = signature;
}

function updateThresholdNotification(
  control,
  events,
  state,
  observedRoute,
  observedCurrentAccountId,
  thresholdPercent,
  now,
) {
  const currentId = observedCurrentAccountId;
  const current = state.accounts.find((account) => account.id === currentId);
  if (!current || !Number.isFinite(current.effectiveRemainingPercent)) return;
  const slot = accountSlot(state.accounts, currentId);
  const remaining = current.effectiveRemainingPercent;
  const side = remaining > thresholdPercent ? "above" : "at_or_below";
  const windowKey = effectiveWindowKey(current);
  const previous = control.monitors[slot] ?? null;

  if (control.activeNotification?.targetSlot === slot) {
    appendEvent(events, {
      at: now,
      type: "notification_cleared",
      reasonCode: "switch_complete",
      targetSlot: slot,
    });
    control.activeNotification = null;
  }

  if (side === "above" && control.activeNotification?.lowSlot === slot) {
    appendEvent(events, {
      at: now,
      type: "notification_cleared",
      reasonCode: "quota_recovered",
      lowSlot: slot,
    });
    control.activeNotification = null;
  }

  const target = state.accounts.find((account) => account.id === observedRoute?.targetAccountId);
  const eligible =
    side === "at_or_below" &&
    observedRoute?.reasonCode === "current_at_or_below_threshold" &&
    target &&
    Number.isFinite(target.effectiveRemainingPercent) &&
    target.effectiveRemainingPercent > thresholdPercent;
  const crossed = previous?.side === "above";
  const enteredNewWindow =
    previous?.side === "at_or_below" &&
    previous.windowKey != null &&
    windowKey != null &&
    previous.windowKey !== windowKey;

  if (eligible && (crossed || enteredNewWindow)) {
    const id = crypto.randomUUID();
    const notification = {
      status: "pending",
      id,
      lowSlot: slot,
      targetSlot: accountSlot(state.accounts, target.id),
      lowRemainingPercent: remaining,
      targetRemainingPercent: target.effectiveRemainingPercent,
      thresholdPercent,
      windowKey,
      createdAt: now,
      deliveredAt: null,
      actionAt: null,
    };
    control.activeNotification = notification;
    control.lastNotification = notification;
    appendEvent(events, {
      at: now,
      type: "low_quota_notification_queued",
      trigger: crossed ? "threshold_crossing" : "new_quota_window",
      lowSlot: slot,
      targetSlot: accountSlot(state.accounts, target.id),
      lowRemainingPercent: remaining,
      targetRemainingPercent: target.effectiveRemainingPercent,
      thresholdPercent,
      windowKey,
    });
  }

  control.monitors[slot] = { side, windowKey, observedAt: now };

  const finalSlot = accountSlot(state.accounts, state.desktop?.currentAccountId);
  if (finalSlot !== slot && control.activeNotification?.targetSlot === finalSlot) {
    appendEvent(events, {
      at: now,
      type: "notification_cleared",
      reasonCode: "switch_complete",
      targetSlot: finalSlot,
    });
    control.activeNotification = null;
  }
}

function buildSafeState(state, control, now) {
  const autoSwitchWhenSafe = state.autoSwitchWhenSafe === true;
  const paused = state.paused === true;
  return {
    version: 2,
    updatedAt: now,
    accounts: state.accounts,
    route: state.route,
    desktop: state.desktop,
    compatibility: state.compatibility,
    paused,
    autoSwitchWhenSafe,
    automationStatus: !autoSwitchWhenSafe
      ? "disabled"
      : paused
        ? "enabled_paused"
        : "enabled_ready",
    notification: publicNotification(control, state.accounts),
    quotaDisplay: state.quotaDisplay ?? defaultQuotaDisplay(),
  };
}

export async function readState(paths) {
  return readJson(paths.state, {
    version: 2,
    updatedAt: null,
    accounts: [],
    route: { action: "hold", reasonCode: "not_started", targetAccountId: null },
    desktop: { currentAccountId: null, appRunning: null, preparedSwitchTarget: null },
    compatibility: { approved: false, reasonCode: "not_checked", installed: null },
    paused: false,
    autoSwitchWhenSafe: false,
    automationStatus: "disabled",
    notification: publicNotification(defaultControl()),
    quotaDisplay: defaultQuotaDisplay(),
  });
}

export async function writeState(paths, state, {
  observedRoute = state.route,
  observedCurrentAccountId = state.desktop?.currentAccountId,
  thresholdPercent = null,
  now = new Date().toISOString(),
} = {}) {
  return withProcessLock(paths.stateLock, async () => {
    const current = await readState(paths);
    state.desktop = mergeDesktopIdentity(current.desktop, state.desktop);
    const control = await readJson(paths.routingControl, defaultControl());
    const events = await readJson(paths.routingEvents, defaultEvents());
    const currentConfig = await readJson(paths.config, null);
    if (typeof currentConfig?.paused === "boolean") state.paused = currentConfig.paused;
    if (typeof currentConfig?.desktop?.autoSwitchWhenSafe === "boolean") {
      state.autoSwitchWhenSafe = currentConfig.desktop.autoSwitchWhenSafe;
    }
    updateRouteEvent(control, events, state, now);
    if (Number.isFinite(thresholdPercent)) {
      updateThresholdNotification(
        control,
        events,
        state,
        observedRoute,
        observedCurrentAccountId,
        thresholdPercent,
        now,
      );
    }
    const safeState = buildSafeState(state, control, now);
    await writeJsonAtomic(paths.routingControl, control);
    await writeJsonAtomic(paths.routingEvents, events);
    await writeJsonAtomic(paths.state, safeState);
    return safeState;
  }, { waitMs: 30_000 });
}

export async function syncOperationalState(paths, { paused, autoSwitchWhenSafe }) {
  return withProcessLock(paths.stateLock, async () => {
    const current = await readState(paths);
    const control = await readJson(paths.routingControl, defaultControl());
    const safeState = buildSafeState({
      ...current,
      paused,
      autoSwitchWhenSafe,
    }, control, new Date().toISOString());
    await writeJsonAtomic(paths.state, safeState);
    return safeState;
  }, { waitMs: 30_000 });
}

export async function syncCompatibilityState(paths, compatibility) {
  return withProcessLock(paths.stateLock, async () => {
    const current = await readState(paths);
    const control = await readJson(paths.routingControl, defaultControl());
    const currentConfig = await readJson(paths.config, null);
    const safeState = buildSafeState({
      ...current,
      compatibility,
      paused: currentConfig?.paused ?? current.paused,
      autoSwitchWhenSafe:
        currentConfig?.desktop?.autoSwitchWhenSafe ?? current.autoSwitchWhenSafe,
    }, control, new Date().toISOString());
    await writeJsonAtomic(paths.state, safeState);
    return safeState;
  }, { waitMs: 30_000 });
}

export async function syncQuotaDisplayState(paths, update) {
  return withProcessLock(paths.stateLock, async () => {
    const current = await readState(paths);
    const previous = current.quotaDisplay ?? defaultQuotaDisplay();
    const previousBySlot = new Map((previous.accounts ?? []).map((item) => [item.accountSlot, item]));
    const accounts = (update.accounts ?? []).map((item) => item.status === "fresh"
      ? item
      : {
          ...(previousBySlot.get(item.accountSlot) ?? { accountSlot: item.accountSlot, windows: [] }),
          ...item,
          status: "error",
          attemptedAt: update.attemptedAt,
        });
    const quotaDisplay = { ...defaultQuotaDisplay(), ...update, accounts };
    const desktopMapping = await readJson(paths.desktopCurrent, {
      accountId: null,
      updatedAt: null,
    });
    let desktop = current.desktop;
    if (
      typeof desktopMapping.accountId === "string" &&
      Number.isFinite(Date.parse(desktopMapping.updatedAt ?? ""))
    ) {
      desktop = mergeDesktopIdentity(current.desktop, {
        ...current.desktop,
        currentAccountId: desktopMapping.accountId,
        currentAccountStatus: "mapped",
        currentAccountSource: "desktop_mapping",
        currentAccountObservedAt: desktopMapping.updatedAt,
      });
    }
    const confirmedSlotExists = accounts.some(
      (item) => item.accountSlot === update.currentAccountSlot,
    );
    if (Number.isFinite(Date.parse(update.currentAccountObservedAt ?? ""))) {
      const identityConfirmed = update.currentAccountStatus === "confirmed" &&
        typeof update.currentAccountSlot === "string" &&
        confirmedSlotExists;
      desktop = mergeDesktopIdentity(desktop, {
        ...desktop,
        currentAccountId: identityConfirmed ? update.currentAccountSlot : null,
        currentAccountStatus: identityConfirmed ? "confirmed" : update.currentAccountStatus,
        currentAccountSource: "ambient_identity",
        currentAccountObservedAt: update.currentAccountObservedAt,
      });
    }
    const safeState = {
      ...current,
      updatedAt: update.attemptedAt,
      desktop,
      quotaDisplay,
    };
    await writeJsonAtomic(paths.state, safeState);
    return quotaDisplay;
  }, { waitMs: 5_000 });
}

async function updateNotificationReceipt(paths, id, type) {
  return withProcessLock(paths.stateLock, async () => {
    const control = await readJson(paths.routingControl, defaultControl());
    if (!control.activeNotification || control.activeNotification.id !== id) {
      throw new Error("notification_not_pending");
    }
    const now = new Date().toISOString();
    const events = await readJson(paths.routingEvents, defaultEvents());
    if (type === "delivered" && control.activeNotification.status === "pending") {
      control.activeNotification.status = "delivered";
      control.activeNotification.deliveredAt = now;
      appendEvent(events, {
        at: now,
        type: "low_quota_notification_delivered",
        lowSlot: control.activeNotification.lowSlot,
      });
    } else if (type === "action") {
      if (control.activeNotification.status === "pending") {
        control.activeNotification.status = "delivered";
        control.activeNotification.deliveredAt = now;
        appendEvent(events, {
          at: now,
          type: "low_quota_notification_delivered",
          lowSlot: control.activeNotification.lowSlot,
        });
      }
      control.activeNotification.actionAt = now;
      appendEvent(events, {
        at: now,
        type: "low_quota_notification_action",
        action: "safe_switch_entry",
      });
    }
    control.lastNotification = structuredClone(control.activeNotification);
    const current = await readState(paths);
    const safeState = {
      ...current,
      updatedAt: now,
      notification: publicNotification(control, current.accounts ?? []),
    };
    await writeJsonAtomic(paths.routingControl, control);
    await writeJsonAtomic(paths.routingEvents, events);
    await writeJsonAtomic(paths.state, safeState);
    return safeState.notification;
  }, { waitMs: 30_000 });
}

export async function markNotificationDelivered(paths, id) {
  return updateNotificationReceipt(paths, id, "delivered");
}

export async function markNotificationAction(paths, id) {
  return updateNotificationReceipt(paths, id, "action");
}
