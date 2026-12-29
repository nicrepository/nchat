import { useSyncExternalStore } from "react";

import {
  getChatSocketStatus,
  isChatSocketRefused,
  reconnectChatSocketNow,
  subscribeToChatSocketStatus,
  type ChatSocketStatus,
} from "../chat/chatSocket";
import { useAppearance } from "./useAppearance";

/**
 * What the redesign says about the connection (issue #1389). The socket keeps
 * retrying by itself; this only turns its status into something steady enough
 * to read.
 *
 * - `reconnecting`: on its way back, nothing to do.
 * - `failed`: the quick retries are spent; asking again may help.
 * - `offline`: the device has no network, so asking again would not.
 * - `refused`: the server ended it for good; only a new page starts over.
 */
export type ConnectionIssue = "reconnecting" | "failed" | "offline" | "refused";

/** A drop shorter than this is never mentioned. */
export const CONNECTION_NOTICE_DELAY_MS = 3_000;

export function nextConnectionIssue(
  previous: ConnectionIssue | null,
  status: ChatSocketStatus,
  { online, refused }: { online: boolean; refused: boolean },
): ConnectionIssue | null {
  switch (status) {
    case "connected":
      return null;
    case "failed":
      return refused ? "refused" : "failed";
    case "reconnecting":
      // The socket goes on probing after giving up. Each probe is not news, or
      // the notice would change, and be announced, on every one of them.
      return previous === "failed" ? "failed" : "reconnecting";
    case "connecting":
      return previous;
    case "disconnected":
      // Also what a signed-out tab reports, which is not a lost connection.
      return online ? null : "offline";
  }
}

const listeners = new Set<() => void>();
let issue: ConnectionIssue | null = null;
let shown: ConnectionIssue | null = null;
let timer: number | null = null;
let stop: (() => void) | null = null;

function show(next: ConnectionIssue | null): void {
  if (shown === next) return;
  shown = next;
  for (const listener of [...listeners]) listener();
}

function clearTimer(): void {
  if (timer !== null) window.clearTimeout(timer);
  timer = null;
}

function update(next: ConnectionIssue | null): void {
  issue = next;
  if (next === null) {
    clearTimer();
    show(null);
  } else if (shown !== null) {
    show(next);
  } else {
    timer ??= window.setTimeout(() => {
      timer = null;
      show(issue);
    }, CONNECTION_NOTICE_DELAY_MS);
  }
}

function read(status: ChatSocketStatus): void {
  update(
    nextConnectionIssue(issue, status, {
      online: navigator.onLine,
      refused: isChatSocketRefused(),
    }),
  );
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!stop) {
    stop = subscribeToChatSocketStatus(read);
    read(getChatSocketStatus());
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    stop?.();
    stop = null;
    clearTimer();
    issue = null;
    shown = null;
  };
}

/** The current look does not watch the connection at all. */
const idle = () => () => {};

/** The person asked: say it is being tried, and try it. */
export function retryConnection(): void {
  update("reconnecting");
  reconnectChatSocketNow();
}

/** The connection problem worth showing, or null. Always null in the current look. */
export function useConnectionIssue(): ConnectionIssue | null {
  const { redesign } = useAppearance();
  return useSyncExternalStore(redesign ? subscribe : idle, () => (redesign ? shown : null));
}
