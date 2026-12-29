/**
 * How many people a conversation has and how many are available, under its name
 * (issue #1394).
 *
 * The total is the details endpoint's, asked once the conversation has been open
 * for a moment, so opening it waits for nothing and passing through it costs
 * nothing; it is kept for a while, and asked again when the membership changes.
 * Who is available is the live presence this conversation already receives, so
 * it costs no request and somebody appearing offline is never counted.
 *
 * Until there is an answer, or when there is none, `fallback` says what kind of
 * conversation this is: a count is a detail, never an error to show.
 */

import { useEffect, useState, type ReactNode } from "react";

import { fetchChannelDetails, fetchGroupDetails } from "../chat/chatApi";
import { listenDetailsInvalidation } from "../chat/detailsInvalidation";
import { presenceTargetKey, usePresenceTarget, type TargetPresence } from "../chat/presence";
import { onAuthChange } from "../lib/authSession";

export const sizeDelayMs = 400;
const freshForMs = 5 * 60_000;

/** By presenceTargetKey; one session's, so it goes with it. */
const sizes = new Map<string, { total: number; at: number }>();
onAuthChange(() => sizes.clear());

async function fetchSize(kind: "channel" | "dm", id: string, signal: AbortSignal) {
  return kind === "channel"
    ? (await fetchChannelDetails(id, signal)).memberCount
    : (await fetchGroupDetails(id, signal)).participantCount;
}

function useSize(kind: "channel" | "dm", id: string): number | undefined {
  const key = presenceTargetKey(kind, id);
  const [, answered] = useState(0);
  const [stale, setStale] = useState(0);

  useEffect(() => {
    if (!id) return;
    const known = sizes.get(key);
    if (known && Date.now() - known.at < freshForMs) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetchSize(kind, id, controller.signal).then(
        (total) => {
          if (controller.signal.aborted) return;
          sizes.set(key, { total, at: Date.now() });
          answered((n) => n + 1);
        },
        () => {
          // The header keeps saying what it said.
        },
      );
    }, sizeDelayMs);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [kind, id, key, stale]);

  useEffect(
    () =>
      listenDetailsInvalidation((target) => {
        // Kept on screen until the new answer. A change to this conversation also
        // restarts a request on its way, which may have left before it; a
        // reconnection, which names none, only asks again for what was known.
        const changed = target && presenceTargetKey(target.target_type, target.target_id);
        for (const [known, size] of sizes) {
          if (changed === null || changed === known) size.at = -Infinity;
        }
        if (changed === key || (changed === null && sizes.has(key))) setStale((n) => n + 1);
      }),
    [key],
  );

  return sizes.get(key)?.total;
}

/** Undefined until the server has described the conversation in full. */
function availableIn(presence: TargetPresence): number | undefined {
  if (!presence.covered) return undefined;
  return [...presence.entries.values()].filter((entry) => entry.state === "online").length;
}

const nouns = {
  channel: ["membro", "membros"],
  dm: ["participante", "participantes"],
} as const;

function sizeText(kind: "channel" | "dm", total: number, available: number | undefined): string {
  const people = `${total} ${nouns[kind][total === 1 ? 0 : 1]}`;
  // A public channel is also read by people who never joined it: more available
  // than members is true there, and only confusing in a header.
  if (available === undefined || available > total) return people;
  return `${people}, ${available} ${available === 1 ? "disponível" : "disponíveis"}`;
}

export function ConversationSize({
  kind,
  id,
  fallback,
}: {
  kind: "channel" | "dm";
  id: string;
  fallback: ReactNode;
}) {
  const total = useSize(kind, id);
  const presence = usePresenceTarget(presenceTargetKey(kind, id));
  // A public channel nobody joined explicitly has no members to announce.
  return total ? sizeText(kind, total, availableIn(presence)) : fallback;
}
