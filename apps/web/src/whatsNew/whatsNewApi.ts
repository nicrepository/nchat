/**
 * Claiming a What's New edition (issue #1362).
 *
 * auth-service answers show=true to the first claim of an edition by a person
 * and false to every later one, from any device, so the caller shows the
 * announcement only when told to. The person is the session's; the request
 * carries nothing but the edition number.
 */
import { authenticatedFetch } from "../lib/authClient";

const AUTH_BASE = import.meta.env.VITE_AUTH_API_BASE_URL ?? "/api/auth";

interface ClaimResponse {
  data?: { show?: unknown };
}

export async function claimWhatsNew(seq: number, signal?: AbortSignal): Promise<boolean> {
  const response = await authenticatedFetch<ClaimResponse>(
    `${AUTH_BASE}/me/whats-new/${encodeURIComponent(String(seq))}`,
    { method: "POST", signal },
  );
  return response?.data?.show === true;
}
