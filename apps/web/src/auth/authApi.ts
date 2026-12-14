import { apiFetch } from "../lib/api";

const AUTH_BASE = import.meta.env.VITE_AUTH_API_BASE_URL ?? "/api/auth";

export interface LoginInput {
  email: string;
  password: string;
  deviceName?: string;
}

export interface TokenResponse {
  accessToken: string;
  tokenType: string;
  expiresIn: number;
}

export interface LoginResponse extends TokenResponse {
  user: {
    id: string;
    email: string;
    displayName: string;
    mustChangePassword: boolean;
  };
}

export interface AcceptInviteInput {
  token: string;
  displayName: string;
  fullName?: string;
  password: string;
}

export interface AcceptInviteResponse {
  id: string;
  email: string;
  displayName: string;
  fullName?: string;
  createdAt: string;
}

type RawLoginResponse = {
  access_token: string;
  token_type: string;
  expires_in: number;
  user: {
    id: string;
    email: string;
    display_name: string;
    must_change_password: boolean;
  };
};

type RawTokenResponse = {
  access_token: string;
  token_type: string;
  expires_in: number;
};

type RawAcceptInviteResponse = {
  id: string;
  email: string;
  display_name: string;
  full_name?: string;
  created_at: string;
};

function mapTokenPair(raw: RawTokenResponse): TokenResponse {
  return {
    accessToken: raw.access_token,
    tokenType: raw.token_type,
    expiresIn: raw.expires_in,
  };
}

function mapLoginResponse(raw: RawLoginResponse): LoginResponse {
  return {
    ...mapTokenPair(raw),
    user: {
      id: raw.user.id,
      email: raw.user.email,
      displayName: raw.user.display_name,
      mustChangePassword: raw.user.must_change_password,
    },
  };
}

export function oidcLoginUrl(): string {
  return `${AUTH_BASE}/oidc/keycloak/login`;
}

export async function login(input: LoginInput): Promise<LoginResponse> {
  const raw = await apiFetch<RawLoginResponse>(`${AUTH_BASE}/login`, {
    method: "POST",
    body: JSON.stringify({
      email: input.email,
      password: input.password,
      device_name: input.deviceName,
    }),
  });

  return mapLoginResponse(raw);
}

export async function oidcExchange(code: string): Promise<LoginResponse> {
  const raw = await apiFetch<RawLoginResponse>(`${AUTH_BASE}/oidc/keycloak/exchange`, {
    method: "POST",
    body: JSON.stringify({ code }),
  });

  return mapLoginResponse(raw);
}

/**
 * Request a token refresh. The refresh token is carried automatically via the
 * HttpOnly nchat_rt cookie — no token value is sent in the request body.
 */
export async function refresh(): Promise<TokenResponse> {
  const raw = await apiFetch<RawTokenResponse>(`${AUTH_BASE}/refresh`, {
    method: "POST",
  });

  return mapTokenPair(raw);
}

/**
 * Log out the current session. The refresh token is carried automatically via
 * the HttpOnly nchat_rt cookie — no token value is sent in the request body.
 */
export async function logout(options?: { signal?: AbortSignal }): Promise<void> {
  const init: RequestInit = options?.signal
    ? { method: "POST", signal: options.signal }
    : { method: "POST" };
  await apiFetch<void>(`${AUTH_BASE}/logout`, init);
}

export async function forgotPassword(email: string): Promise<void> {
  await apiFetch<void>(`${AUTH_BASE}/password/forgot`, {
    method: "POST",
    body: JSON.stringify({ email }),
  });
}

export async function resetPassword(token: string, newPassword: string): Promise<void> {
  await apiFetch<void>(`${AUTH_BASE}/password/reset`, {
    method: "POST",
    body: JSON.stringify({ token, new_password: newPassword }),
  });
}

export async function acceptInvite(input: AcceptInviteInput): Promise<AcceptInviteResponse> {
  const raw = await apiFetch<RawAcceptInviteResponse>(`${AUTH_BASE}/invites/accept`, {
    method: "POST",
    body: JSON.stringify({
      token: input.token,
      display_name: input.displayName,
      full_name: input.fullName,
      password: input.password,
    }),
  });

  return {
    id: raw.id,
    email: raw.email,
    displayName: raw.display_name,
    fullName: raw.full_name,
    createdAt: raw.created_at,
  };
}
