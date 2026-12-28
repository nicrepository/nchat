import { clearPendingReads } from "../chat/pendingReadPersistence";

const ACCESS_TOKEN_KEY = "nchat_at";

/**
 * Why the stored session changed. "refresh" is a rotation of the session that
 * was already installed — same user, same session, a new access token — and
 * every other change is "session". Both advance the generation; the reason is
 * for listeners whose state belongs to the session rather than to the token.
 */
export type AuthChange = "session" | "refresh";

type AuthChangeListener = (change: AuthChange) => void;

const listeners = new Set<AuthChangeListener>();
const logoutNoticeListeners = new Set<() => void>();

/**
 * Counts how many times the stored session has been installed, replaced or
 * removed.
 *
 * It exists so a screen can tell "still the same session" from "a different
 * session" without inspecting the token. Presence alone cannot: replacing
 * session A with session B leaves a token present both before and after, so a
 * view keyed on presence would keep showing A's data under B's identity.
 *
 * Monotonic and never reused, so no two sessions of a page's lifetime share a
 * value — including two sessions of the same user, which must still invalidate
 * anything fetched under the first.
 *
 * It is a frontend cache key and nothing more: it is not persisted, not sent to
 * any server, and grants no authority. Every access decision stays server-side,
 * where the token is verified.
 */
let sessionGeneration = 0;
let sessionBoundaryGeneration = 0;

/** Current session generation. Changes on every setTokens and clearTokens. */
export function getSessionGeneration(): number {
  return sessionGeneration;
}

/** Snapshot of the existing generation at the last replacement/logout, not refresh. */
export function getSessionBoundaryGeneration(): number {
  return sessionBoundaryGeneration;
}

function notifyAuthChange(change: AuthChange): void {
  for (const listener of listeners) {
    listener(change);
  }
}

/**
 * Register a callback that fires whenever tokens are set or cleared.
 * Returns an unsubscribe function.
 */
export function onAuthChange(listener: AuthChangeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export type LogoutNotice = "remote_revocation_unconfirmed";

let loggingOut = false;
let logoutNotice: LogoutNotice | null = null;
let lastSessionInstalledAt = 0;

/** Reset listener state. For test isolation only. */
export function _resetListeners(): void {
  listeners.clear();
  logoutNoticeListeners.clear();
  loggingOut = false;
  logoutNotice = null;
  lastSessionInstalledAt = 0;
}

/** Register a callback fired when a non-empty logout notice arrives asynchronously. */
export function onLogoutNoticeChange(listener: () => void): () => void {
  logoutNoticeListeners.add(listener);
  return () => {
    logoutNoticeListeners.delete(listener);
  };
}

/**
 * Mark an active logout attempt synchronously before awaiting network I/O so
 * new authenticated requests and in-flight refreshes abort immediately.
 */
export function beginLogoutIntent(): void {
  loggingOut = true;
}

/** Clear the active logout-in-progress flag once cleanup settles. */
export function endLogoutIntent(): void {
  loggingOut = false;
}

export function isLoggingOut(): boolean {
  return loggingOut;
}

export function getLastSessionInstalledAt(): number {
  return lastSessionInstalledAt;
}

/** Read without clearing any pending logout notice for LoginPage. */
export function peekLogoutNotice(): LogoutNotice | null {
  return logoutNotice;
}

/**
 * Store a non-sensitive UI notice explaining remote revocation outcome. Kept
 * in module memory (never Web Storage or URLs) and cleared on login or consume.
 */
export function setLogoutNotice(notice: LogoutNotice | null): void {
  logoutNotice = notice;
  for (const listener of logoutNoticeListeners) {
    listener();
  }
}

/** Read and clear any pending one-shot logout notice for LoginPage. */
export function consumeLogoutNotice(): LogoutNotice | null {
  const current = logoutNotice;
  logoutNotice = null;
  return current;
}

/**
 * Persist the access token in sessionStorage.
 * The refresh token is managed server-side via an HttpOnly cookie — it is
 * never stored in Web Storage.
 */
export function setTokens(accessToken: string, change: AuthChange = "session"): void {
  sessionStorage.setItem(ACCESS_TOKEN_KEY, accessToken);
  // Bumped unconditionally, before notifying: a listener reading the generation
  // during the notification must already see the new one. Installing over an
  // existing token is a replacement, not a no-op, even when the token is
  // identical — sameness of string is not sameness of session.
  sessionGeneration += 1;
  if (change === "session") {
    sessionBoundaryGeneration = sessionGeneration;
    loggingOut = false;
    logoutNotice = null;
    lastSessionInstalledAt = Date.now();
    // Reads one session left unsaved are never sent by the next, even the same
    // user's (#1220). Here because the chat may not be mounted when it ends.
    clearPendingReads();
  }
  notifyAuthChange(change);
}

export function getAccessToken(): string | null {
  return sessionStorage.getItem(ACCESS_TOKEN_KEY);
}

export function clearTokens(): void {
  sessionStorage.removeItem(ACCESS_TOKEN_KEY);
  clearPendingReads();
  // Logout ends a session as surely as login starts one, so it advances the
  // generation too. Without this, logging out and back in as the same user
  // could land on the generation the first session already used.
  sessionGeneration += 1;
  sessionBoundaryGeneration = sessionGeneration;
  notifyAuthChange("session");
}

export function isAuthenticated(): boolean {
  return !loggingOut && sessionStorage.getItem(ACCESS_TOKEN_KEY) !== null;
}

/**
 * Where a sign-in without a destination of its own lands: "/" redirects to
 * "/chat", the chat's home (issue #1123). Any other destination — a
 * conversation, the search, a call, the admin pages — is one the user asked for.
 */
const CHAT_HOME_DESTINATIONS = new Set(["/", "/chat", "/chat/"]);

/**
 * The session generation an interactive sign-in into the chat's home started,
 * or null (issue #1123).
 *
 * Bound to the generation, not a boolean, so it belongs to that one session:
 * any later setTokens or clearTokens — logout, a different sign-in, a silent
 * recovery, a rotation — advances the generation and the mark no longer
 * matches. Nothing has to remember to clear it.
 *
 * Module memory on purpose, never Web Storage or history state: a reload and a
 * new tab start without it, which is exactly what makes them "not a fresh
 * login". It is a one-shot UI hint, holds no identity and grants nothing.
 */
let freshLoginGeneration: number | null = null;

/**
 * Called by the sign-in flows right after setTokens installed the new session,
 * with the destination they navigate to. Only the chat's home is marked, so a
 * sign-in that goes elsewhere leaves no intention behind for a later entry.
 */
export function markFreshLogin(destination: string): void {
  freshLoginGeneration = CHAT_HOME_DESTINATIONS.has(destination) ? sessionGeneration : null;
}

/** True only while the session the sign-in installed is still the current one. */
export function isFreshLogin(): boolean {
  return freshLoginGeneration === sessionGeneration;
}

/** Spent by the first chat entry after the sign-in, whatever it decided. */
export function clearFreshLogin(): void {
  freshLoginGeneration = null;
}
