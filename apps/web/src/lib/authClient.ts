import { refresh, type TokenResponse } from "../auth/authApi";
import { ApiRequestError, apiFetch, type ResponseParser } from "./api";
import {
  clearTokens,
  getAccessToken,
  getSessionBoundaryGeneration,
  isLoggingOut,
  setTokens,
} from "./authSession";

/**
 * Auth endpoint path prefixes (by pathname) excluded from auto-refresh.
 * These functions call apiFetch directly, so they never reach authenticatedFetch
 * in normal usage — this list is a safety net.
 */
export const AUTH_SKIP_PREFIXES = [
  "/api/auth/login",
  "/api/auth/refresh",
  "/api/auth/password",
  "/api/auth/oidc",
  "/api/auth/invites",
  "/api/auth/logout",
] as const;

/**
 * Returns true if the URL's pathname matches an auth endpoint prefix.
 */
function isAuthUrl(url: string): boolean {
  let pathname: string;
  try {
    pathname = new URL(url, window.location.origin).pathname;
  } catch {
    pathname = url;
  }
  return AUTH_SKIP_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(prefix + "/"),
  );
}

/**
 * Normalize any HeadersInit form into a plain Record<string, string>, injecting
 * the Authorization header when an access token is provided.
 */
function buildHeaders(
  existing: HeadersInit | undefined,
  accessToken: string | null,
): Record<string, string> {
  const headers = new Headers(existing);
  if (accessToken !== null) {
    headers.set("authorization", `Bearer ${accessToken}`);
  }
  return Object.fromEntries(headers.entries());
}

/**
 * Records the most recent successful refresh rotation committed by this module.
 * Used by the late-arrival guard: maps the expired AT to the newly-issued AT.
 * The refresh token is HttpOnly and never stored in JS.
 */
type AppliedRefreshRotation = {
  fromAccessToken: string;
  toAccessToken: string;
};

/**
 * Generation-bound in-flight refresh state. Each session generation (identified
 * by the expired access token that triggered it) has at most one pending refresh
 * call. Cross-session requests each get their own independent refresh call.
 */
type InflightRefresh = {
  accessToken: string | null; // the expired AT that triggered this refresh
  promise: Promise<TokenResponse>;
};

let lastAppliedRefreshRotation: AppliedRefreshRotation | null = null;
let inflightRefresh: InflightRefresh | null = null;

/** Reset module-level concurrency state. For test isolation only. */
export function _resetState(): void {
  inflightRefresh = null;
  lastAppliedRefreshRotation = null;
}

/**
 * Returns a void-settled promise for any active token refresh so logout can
 * serialize backend revocation after an already in-flight refresh settles.
 */
export function getInflightRefreshPromise(): Promise<void> | null {
  if (!inflightRefresh) return null;
  return inflightRefresh.promise.then(
    () => undefined,
    () => undefined,
  );
}

/**
 * How a request actually reaches the network.
 *
 * It exists so the upload transport (apiUpload, which reports progress) can be
 * used *through* this module instead of beside it. Everything below — the
 * bearer header, the single refresh-and-retry on 401, the late-arrival guard and
 * the session-binding guard — is the same for both transports, and a second copy
 * of that logic living in the file client is exactly what this avoids.
 */
export type RequestSender = <T>(
  url: string,
  init: RequestInit,
  parse?: ResponseParser<T>,
) => Promise<T>;

/**
 * Authenticated wrapper around apiFetch.
 *
 * - Injects `Authorization: Bearer <access_token>` for every call.
 * - On 401 from a non-auth endpoint, attempts a single token refresh and retries once.
 * - The refresh token is HttpOnly and sent automatically by the browser via cookie;
 *   it is never read or stored in JavaScript.
 * - Late-arrival guard: if the stored access token changed while the request was in
 *   flight (a concurrent request already refreshed), retries immediately with the
 *   newer token instead of triggering another refresh.
 * - Generation-bound concurrency guard: concurrent 401s sharing the same expired AT
 *   share one refresh promise. Requests with a different AT each create their own.
 * - Session-binding guard: after the refresh settles, actions are conditional on
 *   the stored access token:
 *     - First settler (AT unchanged): calls setTokens, then retries.
 *     - Concurrent waiter (AT === newTokens.accessToken): falls through to retry.
 *     - External session change (logout / newer login): throws original 401.
 */
function isSessionBoundaryValid(startBoundary: number): boolean {
  return !isLoggingOut() && getSessionBoundaryGeneration() === startBoundary;
}

function canRetryRotatedToken(
  originalAccessToken: string | null,
  currentAccessToken: string | null,
): boolean {
  const rotation = lastAppliedRefreshRotation;
  return (
    originalAccessToken !== null &&
    rotation !== null &&
    rotation.fromAccessToken === originalAccessToken &&
    currentAccessToken === rotation.toAccessToken
  );
}

async function resolveRefreshTokens(
  originalAccessToken: string | null,
  startBoundary: number,
  authErr: unknown,
): Promise<TokenResponse> {
  if (!inflightRefresh || inflightRefresh.accessToken !== originalAccessToken) {
    inflightRefresh = { accessToken: originalAccessToken, promise: refresh() };
  }
  const captured = inflightRefresh;

  try {
    return await captured.promise;
  } catch {
    try {
      if (isSessionBoundaryValid(startBoundary) && getAccessToken() === originalAccessToken) {
        clearTokens();
        if (lastAppliedRefreshRotation?.fromAccessToken === originalAccessToken) {
          lastAppliedRefreshRotation = null;
        }
      }
      throw authErr;
    } finally {
      if (inflightRefresh === captured) inflightRefresh = null;
    }
  } finally {
    if (inflightRefresh === captured) inflightRefresh = null;
  }
}

function commitRefreshedAccessToken(
  originalAccessToken: string | null,
  startBoundary: number,
  newAccessToken: string,
  authErr: unknown,
): void {
  if (!isSessionBoundaryValid(startBoundary)) {
    throw authErr;
  }
  const currentAT = getAccessToken();
  if (currentAT === originalAccessToken) {
    setTokens(newAccessToken, "refresh");
    lastAppliedRefreshRotation = {
      fromAccessToken: originalAccessToken ?? "",
      toAccessToken: newAccessToken,
    };
    return;
  }
  if (currentAT !== newAccessToken) {
    throw authErr;
  }
}

export async function authenticatedFetch<T>(
  url: string,
  init: RequestInit,
  parse?: ResponseParser<T>,
  send: RequestSender = apiFetch,
): Promise<T> {
  if (isLoggingOut()) {
    throw new ApiRequestError(401, "session_logging_out", "Session is ending");
  }
  const startBoundary = getSessionBoundaryGeneration();
  const originalAccessToken = getAccessToken();

  try {
    return await send<T>(
      url,
      {
        ...init,
        headers: buildHeaders(init.headers, originalAccessToken),
      },
      parse,
    );
  } catch (err) {
    if (!(err instanceof ApiRequestError) || err.status !== 401 || isAuthUrl(url)) {
      throw err;
    }
    if (isLoggingOut()) {
      throw err;
    }

    const currentAccessToken = getAccessToken();
    if (currentAccessToken !== originalAccessToken) {
      if (canRetryRotatedToken(originalAccessToken, currentAccessToken)) {
        return send<T>(
          url,
          { ...init, headers: buildHeaders(init.headers, currentAccessToken) },
          parse,
        );
      }
      throw err;
    }

    const newTokens = await resolveRefreshTokens(originalAccessToken, startBoundary, err);
    commitRefreshedAccessToken(originalAccessToken, startBoundary, newTokens.accessToken, err);
    return send<T>(url, { ...init, headers: buildHeaders(init.headers, getAccessToken()) }, parse);
  }
}
