import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "../lib/api";
import { _resetState, authenticatedFetch } from "../lib/authClient";
import {
  _resetListeners,
  consumeLogoutNotice,
  getAccessToken,
  isAuthenticated,
  isLoggingOut,
  setTokens,
} from "../lib/authSession";
import * as authApi from "./authApi";
import {
  LOGOUT_CHANNEL_NAME,
  _resetLogoutState,
  installCrossTabLogoutListener,
  performLogout,
} from "./logoutSession";

class FakeBroadcastChannel {
  static channels = new Map<string, Set<FakeBroadcastChannel>>();
  readonly name: string;
  onmessage: ((event: MessageEvent) => void) | null = null;
  closed = false;

  constructor(name: string) {
    this.name = name;
    let peers = FakeBroadcastChannel.channels.get(name);
    if (!peers) {
      peers = new Set();
      FakeBroadcastChannel.channels.set(name, peers);
    }
    peers.add(this);
  }

  postMessage(data: unknown): void {
    const peers = FakeBroadcastChannel.channels.get(this.name);
    if (!peers) return;
    for (const peer of peers) {
      if (peer !== this && !peer.closed && peer.onmessage) {
        peer.onmessage({ data } as MessageEvent);
      }
    }
  }

  close(): void {
    this.closed = true;
    FakeBroadcastChannel.channels.get(this.name)?.delete(this);
  }
}

beforeEach(() => {
  sessionStorage.clear();
  _resetListeners();
  _resetState();
  _resetLogoutState();
  FakeBroadcastChannel.channels.clear();
  vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sessionStorage.clear();
});

describe("logoutSession", () => {
  it("clears tokens and marks logout intent synchronously before backend resolves", async () => {
    setTokens("at_1");
    let resolveLogout!: () => void;
    const logoutSpy = vi
      .spyOn(authApi, "logout")
      .mockImplementation(() => new Promise<void>((r) => (resolveLogout = r)));

    const promise = performLogout();
    expect(isLoggingOut()).toBe(true);
    expect(getAccessToken()).toBeNull();
    expect(isAuthenticated()).toBe(false);

    await vi.waitFor(() => expect(logoutSpy).toHaveBeenCalledTimes(1));
    resolveLogout();
    const res = await promise;
    expect(res).toEqual({ remoteRevoked: true });
    expect(isLoggingOut()).toBe(false);
    expect(consumeLogoutNotice()).toBeNull();
  });

  it("deduplicates concurrent double-click logout calls into one API request", async () => {
    setTokens("at_1");
    let resolveLogout!: () => void;
    const logoutSpy = vi
      .spyOn(authApi, "logout")
      .mockImplementation(() => new Promise<void>((r) => (resolveLogout = r)));

    const first = performLogout();
    const second = performLogout();
    expect(first).toBe(second);

    await vi.waitFor(() => expect(logoutSpy).toHaveBeenCalledTimes(1));
    resolveLogout();
    expect(await second).toEqual({ remoteRevoked: true });
  });

  it("records unconfirmed remote revocation notice on backend error or timeout", async () => {
    setTokens("at_1");
    vi.spyOn(authApi, "logout").mockRejectedValueOnce(
      new ApiRequestError(503, "service_unavailable", "db down"),
    );

    const res = await performLogout();
    expect(res).toEqual({ remoteRevoked: false });
    expect(getAccessToken()).toBeNull();
    expect(consumeLogoutNotice()).toBe("remote_revocation_unconfirmed");
  });

  it("awaits in-flight refresh before calling backend logout so newer Set-Cookie is revoked", async () => {
    setTokens("expired_at");
    const order: string[] = [];
    let resolveRefresh!: (v: authApi.TokenResponse) => void;
    vi.spyOn(authApi, "refresh").mockImplementation(
      () =>
        new Promise<authApi.TokenResponse>((resolve) => {
          order.push("refresh:start");
          resolveRefresh = (v) => {
            order.push("refresh:done");
            resolve(v);
          };
        }),
    );
    vi.spyOn(authApi, "logout").mockImplementation(async () => {
      order.push("logout:call");
    });

    const sender = vi.fn().mockRejectedValueOnce(new ApiRequestError(401, "expired", "401"));
    const fetchPromise = authenticatedFetch(
      "/api/chat/sidebar",
      { method: "GET" },
      undefined,
      sender,
    );
    await vi.waitFor(() => expect(order).toContain("refresh:start"));

    const logoutPromise = performLogout();
    expect(order).not.toContain("logout:call");

    resolveRefresh({ accessToken: "late_at", tokenType: "Bearer", expiresIn: 900 });
    await expect(fetchPromise).rejects.toBeInstanceOf(ApiRequestError);
    await logoutPromise;

    expect(order).toEqual(["refresh:start", "refresh:done", "logout:call"]);
    expect(getAccessToken()).toBeNull();
  });

  it("never wipes a fast re-login or attaches stale notice when slow logout rejects later", async () => {
    setTokens("user_a_at");
    let rejectSlowLogout!: (err: Error) => void;
    const logoutSpy = vi
      .spyOn(authApi, "logout")
      .mockImplementation(() => new Promise<void>((_, reject) => (rejectSlowLogout = reject)));

    const logoutPromise = performLogout();
    expect(getAccessToken()).toBeNull();

    // User immediately signs in as Account B before Account A's /logout responds.
    setTokens("user_b_at", "session");
    expect(isAuthenticated()).toBe(true);
    expect(isLoggingOut()).toBe(false);

    await vi.waitFor(() => expect(logoutSpy).toHaveBeenCalledTimes(1));
    rejectSlowLogout(new Error("network timeout"));
    const res = await logoutPromise;

    expect(res).toEqual({ remoteRevoked: false });
    expect(getAccessToken()).toBe("user_b_at");
    expect(isAuthenticated()).toBe(true);
    expect(consumeLogoutNotice()).toBeNull();
  });

  it("broadcasts logout to sibling tabs without secrets/PII and ignores broadcasts predating newer logins", async () => {
    const receivedPayloads: unknown[] = [];
    const probe = new FakeBroadcastChannel(LOGOUT_CHANNEL_NAME);
    probe.onmessage = (event) => receivedPayloads.push(event.data);

    // Tab B holds an older session installed before broadcast.
    setTokens("tab_b_at", "session");
    const uninstall = installCrossTabLogoutListener();

    // Simulate Tab A broadcasting logout after Tab B installed its session.
    const futureSentAt = Date.now() + 10;
    const senderChannel = new FakeBroadcastChannel(LOGOUT_CHANNEL_NAME);
    senderChannel.postMessage({ type: "logout", sentAt: futureSentAt });
    expect(getAccessToken()).toBeNull();
    expect(isAuthenticated()).toBe(false);

    // If a stale broadcast arrives after a newer login, keep the newer session intact.
    setTokens("newer_session_at", "session");
    senderChannel.postMessage({ type: "logout", sentAt: 1 });
    expect(getAccessToken()).toBe("newer_session_at");

    // Verify performLogout broadcast carries no credentials or PII.
    receivedPayloads.length = 0;
    vi.spyOn(authApi, "logout").mockResolvedValueOnce();
    await performLogout();
    expect(receivedPayloads).toHaveLength(1);
    const serialized = JSON.stringify(receivedPayloads[0]);
    expect(serialized).not.toMatch(/at_|Bearer|email|password|sessionStorage/i);

    uninstall();
    probe.close();
    senderChannel.close();
  });
});
