/**
 * The messages that did not go out (issue #1397), beside the drafts they came
 * from and with the same life: this tab's memory, across conversations, until
 * the session ends. Never written to storage.
 */

import { useCallback, useEffect, useMemo, useState } from "react";

import type { ConversationDraft } from "./conversationDraft";
import type { UnsentMessage } from "./messages/unsentMessage";

export interface FailedSend {
  /** The message as it was asked for, to be repeated as it was. */
  message: UnsentMessage;
  /** What it took out of the draft, to be given back by "Editar". */
  draft: Pick<ConversationDraft, "text" | "attachments" | "replyToMessageId">;
  /** The router state that carried its quote, if any. */
  reference: unknown;
  error: unknown;
  retrying: boolean;
}

export interface FailedSendsApi {
  failedSends: ReadonlyMap<string, readonly FailedSend[]>;
  addFailedSend: (draftKey: string, failed: FailedSend) => void;
  updateFailedSend: (draftKey: string, key: string, patch: Partial<FailedSend>) => void;
  removeFailedSend: (draftKey: string, key: string) => void;
  /** Logout / account switch. */
  clearFailedSends: () => void;
}

export function useFailedSends(): FailedSendsApi {
  const [failedSends, setFailedSends] = useState<ReadonlyMap<string, readonly FailedSend[]>>(
    () => new Map(),
  );

  const change = useCallback(
    (draftKey: string, next: (items: readonly FailedSend[]) => readonly FailedSend[]) =>
      setFailedSends((all) => {
        const items = next(all.get(draftKey) ?? []);
        const copy = new Map(all);
        if (items.length > 0) copy.set(draftKey, items);
        else copy.delete(draftKey);
        return copy;
      }),
    [],
  );

  // Only memory holds them, so leaving the page is what would lose them.
  const holding = failedSends.size > 0;
  useEffect(() => {
    if (!holding) return;
    const ask = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [holding]);

  return useMemo(
    () => ({
      failedSends,
      addFailedSend: (draftKey, failed) => change(draftKey, (items) => [...items, failed]),
      updateFailedSend: (draftKey, key, patch) =>
        change(draftKey, (items) =>
          items.map((item) => (item.message.key === key ? { ...item, ...patch } : item)),
        ),
      removeFailedSend: (draftKey, key) =>
        change(draftKey, (items) => items.filter((item) => item.message.key !== key)),
      clearFailedSends: () => setFailedSends((all) => (all.size === 0 ? all : new Map())),
    }),
    [change, failedSends],
  );
}
