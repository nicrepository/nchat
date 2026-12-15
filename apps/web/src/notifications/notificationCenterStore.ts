import { useSyncExternalStore } from "react";

import { acquireChatSocket, type ChatSocketHandle } from "../chat/chatSocket";
import { isAuthenticated, onAuthChange } from "../lib/authSession";
import {
  fetchNotificationSummary,
  sanitizeNotificationCount,
  type NotificationPriorityCounts,
  type NotificationSummary,
} from "./notificationCenterApi";

export type NotificationBadgeStatus = "idle" | "loading" | "ready" | "error";

export interface NotificationBadgeSnapshot {
  status: NotificationBadgeStatus;
  unreadCount: number | null;
  byPriority: NotificationPriorityCounts;
  userId: string;
  workspaceId: string;
}

export type NotificationRefreshReason = "initial" | "reconnect" | "realtime" | "manual";

export interface RealtimeNotificationEvent {
  type: "notification.created" | "notification.read" | "notification.read_all";
  eventId?: string;
  workspaceId?: string;
  unreadCount?: number;
}

export interface NotificationTelemetryEvent {
  name:
    | "notification_summary_fetch_ok"
    | "notification_summary_fetch_failed"
    | "notification_summary_resync_mismatch"
    | "notification_sidebar_clicked";
  durationMs?: number;
  reason?: NotificationRefreshReason;
  previousCount?: number;
  authoritativeCount?: number;
}

type TelemetrySink = (event: NotificationTelemetryEvent) => void;

const ZERO_PRIORITIES: NotificationPriorityCounts = { high: 0, normal: 0, low: 0 };
const MAX_SEEN_EVENT_IDS = 500;
const SYNC_CHANNEL_NAME = "nchat.notifications.sync.v1";

interface CrossTabSyncMessage {
  type: "summary";
  workspaceId: string;
  userId: string;
  unreadCount: number;
  byPriority: NotificationPriorityCounts;
}

let snapshot: NotificationBadgeSnapshot = {
  status: "idle",
  unreadCount: null,
  byPriority: ZERO_PRIORITIES,
  userId: "",
  workspaceId: "",
};

const subscribers = new Set<() => void>();
const seenEventIds = new Set<string>();
const seenEventQueue: string[] = [];

let contextGeneration = 0;
let activeAbortController: AbortController | null = null;
let inFlightRefresh = false;
let pendingResync = false;
let hasConnectedOnce = false;
let socketHandle: ChatSocketHandle | null = null;
let unsubscribeAuth: (() => void) | null = null;
let syncChannel: BroadcastChannel | null = null;
let telemetrySink: TelemetrySink | null = null;

function notifySubscribers(): void {
  for (const listener of subscribers) {
    listener();
  }
}

function recordTelemetry(event: NotificationTelemetryEvent): void {
  telemetrySink?.(event);
}

/** Sets an optional low-cardinality telemetry sink (never receives PII). */
export function setNotificationTelemetrySink(sink: TelemetrySink | null): void {
  telemetrySink = sink;
}

/** Emits a navigation telemetry event when the user opens Notifications. */
export function trackSidebarNotificationsClick(): void {
  recordTelemetry({ name: "notification_sidebar_clicked" });
}

function contextKey(userId: string, workspaceId: string): string {
  return `${workspaceId}:${userId}`;
}

function abortActiveFetch(): void {
  activeAbortController?.abort();
  activeAbortController = null;
  inFlightRefresh = false;
  pendingResync = false;
}

function rememberEventId(eventId: string | undefined): boolean {
  if (!eventId) return true;
  if (seenEventIds.has(eventId)) return false;
  seenEventIds.add(eventId);
  seenEventQueue.push(eventId);
  if (seenEventQueue.length > MAX_SEEN_EVENT_IDS) {
    const oldest = seenEventQueue.shift();
    if (oldest) seenEventIds.delete(oldest);
  }
  return true;
}

function broadcastSummary(summary: NotificationSummary): void {
  if (!syncChannel || !snapshot.userId || !snapshot.workspaceId) return;
  try {
    const msg: CrossTabSyncMessage = {
      type: "summary",
      workspaceId: snapshot.workspaceId,
      userId: snapshot.userId,
      unreadCount: summary.unreadCount,
      byPriority: summary.byPriority,
    };
    syncChannel.postMessage(msg);
  } catch {
    // Best-effort cross-tab convergence; backend remains authoritative.
  }
}

function isMatchingSyncMessage(raw: unknown): raw is CrossTabSyncMessage {
  if (typeof raw !== "object" || raw === null) return false;
  const msg = raw as Record<string, unknown>;
  return (
    msg.type === "summary" &&
    typeof msg.workspaceId === "string" &&
    typeof msg.userId === "string" &&
    typeof msg.unreadCount === "number" &&
    msg.workspaceId === snapshot.workspaceId &&
    msg.userId === snapshot.userId
  );
}

function ensureSyncChannel(): void {
  if (syncChannel || typeof BroadcastChannel === "undefined") return;
  try {
    syncChannel = new BroadcastChannel(SYNC_CHANNEL_NAME);
    syncChannel.onmessage = (event: MessageEvent) => {
      if (!isMatchingSyncMessage(event.data)) return;
      applySummarySnapshot({
        unreadCount: sanitizeNotificationCount(event.data.unreadCount),
        byPriority: event.data.byPriority ?? ZERO_PRIORITIES,
      });
    };
  } catch {
    syncChannel = null;
  }
}

function closeSyncChannel(): void {
  syncChannel?.close();
  syncChannel = null;
}

function ensureAuthListener(): void {
  if (unsubscribeAuth) return;
  unsubscribeAuth = onAuthChange(() => {
    if (!isAuthenticated()) {
      clearNotificationState();
    }
  });
}

function ensureSocketListener(): void {
  if (socketHandle || typeof WebSocket === "undefined") return;
  socketHandle = acquireChatSocket({
    onOpen: () => {
      if (!snapshot.userId || !snapshot.workspaceId) return;
      if (hasConnectedOnce) {
        void refreshNotificationSummary("reconnect");
      }
      hasConnectedOnce = true;
    },
    onMessage: (frame) => {
      handleSocketFrame(frame);
    },
  });
}

function releaseSocketListener(): void {
  socketHandle?.release();
  socketHandle = null;
  hasConnectedOnce = false;
}

function isRelevantMessagePayload(
  payload: Record<string, unknown>,
  userId: string,
  workspaceId: string,
): boolean {
  if (payload.workspace_id !== workspaceId) return false;
  if (payload.sender_id === userId) return false;
  if (typeof payload.dm_conversation_id === "string" && payload.dm_conversation_id !== "") {
    return true;
  }
  const policy = payload.notification_policy as Record<string, unknown> | undefined;
  if (!policy) return false;
  if (policy.sound_class === "direct") return true;
  const named = policy.named_user_ids;
  return Array.isArray(named) && named.includes(userId);
}

function handleMessageCreatedFrame(frame: Record<string, unknown>): void {
  if (typeof frame.payload !== "object" || frame.payload === null) return;
  const payload = frame.payload as Record<string, unknown>;
  if (!isRelevantMessagePayload(payload, snapshot.userId, snapshot.workspaceId)) return;
  const dedupeKey =
    typeof frame.event_id === "string"
      ? frame.event_id
      : typeof payload.id === "string"
        ? `message:${payload.id}`
        : undefined;
  if (!rememberEventId(dedupeKey)) return;
  void refreshNotificationSummary("realtime");
}

function handleSocketFrame(frame: Record<string, unknown>): void {
  if (!snapshot.userId || !snapshot.workspaceId) return;
  const type = frame.type;
  if (
    type === "notification.created" ||
    type === "notification.read" ||
    type === "notification.read_all"
  ) {
    applyRealtimeNotificationEvent({
      type,
      eventId: typeof frame.event_id === "string" ? frame.event_id : undefined,
      workspaceId: typeof frame.workspace_id === "string" ? frame.workspace_id : undefined,
      unreadCount: typeof frame.unread_count === "number" ? frame.unread_count : undefined,
    });
    return;
  }
  if (type === "message.created") {
    handleMessageCreatedFrame(frame);
  }
}

function applySummarySnapshot(summary: NotificationSummary): void {
  snapshot = {
    ...snapshot,
    status: "ready",
    unreadCount: sanitizeNotificationCount(summary.unreadCount),
    byPriority: summary.byPriority,
  };
  notifySubscribers();
}

function applyRealtimeIncrement(): void {
  if (inFlightRefresh) {
    // Prevent HTTP + WS double-counting by requesting an authoritative resync
    // once the current in-flight fetch finishes.
    pendingResync = true;
    return;
  }
  if (snapshot.status !== "ready" || snapshot.unreadCount === null) {
    void refreshNotificationSummary("realtime");
    return;
  }
  snapshot = {
    ...snapshot,
    unreadCount: snapshot.unreadCount + 1,
  };
  notifySubscribers();
}

function applyRealtimeRead(event: RealtimeNotificationEvent): void {
  if (typeof event.unreadCount === "number") {
    applySummarySnapshot({
      unreadCount: event.unreadCount,
      byPriority: snapshot.byPriority,
    });
    return;
  }
  if (snapshot.status === "ready" && snapshot.unreadCount !== null) {
    const next = event.type === "notification.read_all" ? 0 : Math.max(0, snapshot.unreadCount - 1);
    snapshot = { ...snapshot, unreadCount: next };
    notifySubscribers();
  }
}

/**
 * Processes a realtime notification event with deduplication and
 * non-negative clamping.
 */
export function applyRealtimeNotificationEvent(event: RealtimeNotificationEvent): void {
  if (!snapshot.userId || !snapshot.workspaceId) return;
  if (event.workspaceId && event.workspaceId !== snapshot.workspaceId) return;
  if (!rememberEventId(event.eventId)) return;

  if (event.type === "notification.created") {
    applyRealtimeIncrement();
    return;
  }
  applyRealtimeRead(event);
}

/**
 * Updates the store after the user explicitly marks a notification or all
 * notifications as read, and converges sibling browser tabs.
 */
export function applyAuthoritativeSummary(summary: NotificationSummary): void {
  if (!snapshot.userId || !snapshot.workspaceId) return;
  const sanitized: NotificationSummary = {
    unreadCount: sanitizeNotificationCount(summary.unreadCount),
    byPriority: summary.byPriority,
  };
  applySummarySnapshot(sanitized);
  broadcastSummary(sanitized);
}

function isStaleSummaryRequest(signal: AbortSignal, gen: number, expectedKey: string): boolean {
  return (
    signal.aborted ||
    gen !== contextGeneration ||
    contextKey(snapshot.userId, snapshot.workspaceId) !== expectedKey
  );
}

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function handleSummarySuccess(
  summary: NotificationSummary,
  reason: NotificationRefreshReason,
  startedAt: number,
): void {
  recordTelemetry({
    name: "notification_summary_fetch_ok",
    durationMs: Math.round(nowMs() - startedAt),
    reason,
  });
  if (
    reason === "reconnect" &&
    snapshot.status === "ready" &&
    snapshot.unreadCount !== null &&
    snapshot.unreadCount !== summary.unreadCount
  ) {
    recordTelemetry({
      name: "notification_summary_resync_mismatch",
      reason,
      previousCount: snapshot.unreadCount,
      authoritativeCount: summary.unreadCount,
    });
  }
  applySummarySnapshot(summary);
}

function handleSummaryError(reason: NotificationRefreshReason): void {
  recordTelemetry({
    name: "notification_summary_fetch_failed",
    reason,
  });
  snapshot = {
    ...snapshot,
    status: "error",
    unreadCount: null,
    byPriority: ZERO_PRIORITIES,
  };
  notifySubscribers();
}

function finalizeSummaryRequest(controller: AbortController, gen: number): void {
  if (activeAbortController !== controller) return;
  activeAbortController = null;
  inFlightRefresh = false;
  if (pendingResync && gen === contextGeneration) {
    pendingResync = false;
    void refreshNotificationSummary("realtime");
  }
}

/**
 * Fetches the authoritative summary from notification-service, discarding
 * stale responses from superseded sessions/workspaces.
 */
export async function refreshNotificationSummary(
  reason: NotificationRefreshReason = "manual",
): Promise<void> {
  if (!snapshot.userId || !snapshot.workspaceId) return;
  const gen = contextGeneration;
  const expectedKey = contextKey(snapshot.userId, snapshot.workspaceId);

  activeAbortController?.abort();
  const controller = new AbortController();
  activeAbortController = controller;
  inFlightRefresh = true;
  pendingResync = false;

  const startedAt = nowMs();
  try {
    const summary = await fetchNotificationSummary(controller.signal);
    if (isStaleSummaryRequest(controller.signal, gen, expectedKey)) return;
    handleSummarySuccess(summary, reason, startedAt);
  } catch {
    if (isStaleSummaryRequest(controller.signal, gen, expectedKey)) return;
    handleSummaryError(reason);
  } finally {
    finalizeSummaryRequest(controller, gen);
  }
}

/**
 * Binds the badge store to the authenticated user and active workspace.
 * Switching user/workspace immediately clears any prior count and aborts stale
 * requests so previous-context counts never flash on screen.
 */
export function setNotificationContext(userId: string, workspaceId: string): void {
  if (!userId || !workspaceId) {
    clearNotificationState();
    return;
  }
  if (
    snapshot.userId === userId &&
    snapshot.workspaceId === workspaceId &&
    snapshot.status !== "idle"
  ) {
    return;
  }
  abortActiveFetch();
  contextGeneration += 1;
  seenEventIds.clear();
  seenEventQueue.length = 0;
  hasConnectedOnce = false;
  snapshot = {
    status: "loading",
    unreadCount: null,
    byPriority: ZERO_PRIORITIES,
    userId,
    workspaceId,
  };
  ensureAuthListener();
  ensureSyncChannel();
  ensureSocketListener();
  notifySubscribers();
  void refreshNotificationSummary("initial");
}

/**
 * Immediately clears all notification counts and cancels in-flight requests
 * on logout or context loss.
 */
export function clearNotificationState(): void {
  const wasEmpty =
    snapshot.status === "idle" &&
    snapshot.unreadCount === null &&
    snapshot.userId === "" &&
    snapshot.workspaceId === "";
  abortActiveFetch();
  contextGeneration += 1;
  seenEventIds.clear();
  seenEventQueue.length = 0;
  releaseSocketListener();
  closeSyncChannel();
  if (wasEmpty) return;
  snapshot = {
    status: "idle",
    unreadCount: null,
    byPriority: ZERO_PRIORITIES,
    userId: "",
    workspaceId: "",
  };
  notifySubscribers();
}

export function getNotificationBadgeSnapshot(): NotificationBadgeSnapshot {
  return snapshot;
}

export function subscribeNotificationBadge(listener: () => void): () => void {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

/**
 * Selective hook: only components reading the badge re-render when the count
 * updates, keeping the rest of the sidebar tree untouched.
 */
export function useNotificationBadge(): NotificationBadgeSnapshot {
  return useSyncExternalStore(subscribeNotificationBadge, getNotificationBadgeSnapshot);
}

/** Test-only isolation reset. */
export function _resetNotificationCenterStore(): void {
  clearNotificationState();
  unsubscribeAuth?.();
  unsubscribeAuth = null;
  subscribers.clear();
  telemetrySink = null;
}

(globalThis as Record<string, unknown>).__nchatNotificationStoreReset =
  _resetNotificationCenterStore;
