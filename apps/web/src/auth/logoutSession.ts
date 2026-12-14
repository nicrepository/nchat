import { getInflightRefreshPromise } from "../lib/authClient";
import {
  beginLogoutIntent,
  clearTokens,
  endLogoutIntent,
  getLastSessionInstalledAt,
  getSessionBoundaryGeneration,
  isAuthenticated,
  isLoggingOut,
  setLogoutNotice,
} from "../lib/authSession";
import { logout } from "./authApi";

export const LOGOUT_CHANNEL_NAME = "nchat.auth.logout.v1";
const DEFAULT_LOGOUT_TIMEOUT_MS = 5000;

export interface LogoutResult {
  remoteRevoked: boolean;
}

interface CrossTabLogoutSignal {
  type: "logout";
  sentAt: number;
}

let inflightLogout: Promise<LogoutResult> | null = null;

/** Reset module-level logout promise. For test isolation only. */
export function _resetLogoutState(): void {
  inflightLogout = null;
}

function broadcastCrossTabLogout(sentAt: number): void {
  if (typeof BroadcastChannel === "undefined") return;
  try {
    const channel = new BroadcastChannel(LOGOUT_CHANNEL_NAME);
    const payload: CrossTabLogoutSignal = { type: "logout", sentAt };
    channel.postMessage(payload);
    channel.close();
  } catch {
    // Same-browser cross-tab convergence is best-effort; backend remains authoritative.
  }
}

function isCrossTabLogoutSignal(raw: unknown): raw is CrossTabLogoutSignal {
  if (typeof raw !== "object" || raw === null) return false;
  const msg = raw as Record<string, unknown>;
  return msg.type === "logout" && typeof msg.sentAt === "number" && Number.isFinite(msg.sentAt);
}

async function waitForInflightRefresh(timeoutMs: number): Promise<void> {
  const pendingRefresh = getInflightRefreshPromise();
  if (!pendingRefresh) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pendingRefresh,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function callRemoteLogout(timeoutMs: number): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    await logout({ signal: controller.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function executeLogout(timeoutMs: number): Promise<LogoutResult> {
  const sentAt = Date.now();
  beginLogoutIntent();
  clearTokens();
  const clearedBoundary = getSessionBoundaryGeneration();
  broadcastCrossTabLogout(sentAt);

  try {
    await waitForInflightRefresh(timeoutMs);
    const remoteRevoked = await callRemoteLogout(timeoutMs);
    if (!remoteRevoked && getSessionBoundaryGeneration() === clearedBoundary) {
      setLogoutNotice("remote_revocation_unconfirmed");
    }
    return { remoteRevoked };
  } finally {
    // Only clear logout-in-progress if no newer session already took ownership.
    if (getSessionBoundaryGeneration() === clearedBoundary) {
      endLogoutIntent();
    }
  }
}

/**
 * Centralized single-flight logout flow for the current NChat Web session.
 * Immediately invalidates local state and notifies sibling tabs before awaiting
 * backend revocation, preventing in-flight refreshes or fast re-logins from
 * resurrecting or wiping the wrong session.
 */
export function performLogout(options?: { timeoutMs?: number }): Promise<LogoutResult> {
  if (inflightLogout) return inflightLogout;

  const timeoutMs = options?.timeoutMs ?? DEFAULT_LOGOUT_TIMEOUT_MS;
  const current = executeLogout(timeoutMs).finally(() => {
    if (inflightLogout === current) inflightLogout = null;
  });
  inflightLogout = current;
  return current;
}

/**
 * Listens for logout events from sibling tabs sharing this browser origin.
 * Never transmits or reads tokens/PII; only tears down local state for a tab
 * whose session pre-dates the broadcast signal.
 */
export function installCrossTabLogoutListener(): () => void {
  if (typeof BroadcastChannel === "undefined") return () => {};

  let channel: BroadcastChannel;
  try {
    channel = new BroadcastChannel(LOGOUT_CHANNEL_NAME);
  } catch {
    return () => {};
  }

  channel.onmessage = (event: MessageEvent) => {
    if (!isCrossTabLogoutSignal(event.data)) return;
    if (isLoggingOut() || !isAuthenticated()) return;
    // Ignore broadcasts sent before a newer interactive login settled in this tab.
    if (getLastSessionInstalledAt() > event.data.sentAt) return;
    clearTokens();
  };

  return () => {
    channel.close();
  };
}
