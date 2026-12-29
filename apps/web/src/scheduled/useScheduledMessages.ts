/**
 * Issue #1367: one conversation's scheduled messages, for their author.
 *
 * The list is the server's. It is read when the conversation opens, again a
 * few seconds after the next one is due (by then the dispatcher has sent it,
 * and it leaves the list), and whenever the window comes back to the front —
 * which is how a change made on another device shows up here.
 */
import { useCallback, useEffect, useState } from "react";

import { ApiRequestError } from "../lib/api";
import {
  cancelScheduled,
  createScheduled,
  listScheduled,
  sendScheduledNow,
  updateScheduled,
  type ScheduledChange,
  type ScheduledDraft,
  type ScheduledMessage,
  type ScheduledTargetKind,
} from "./scheduledApi";

/** How long after a message is due the list is read again. */
const AFTER_DUE_MS = 6_000;
/** setTimeout's ceiling; anything farther is simply read on the next focus. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface ScheduledMessages {
  items: ScheduledMessage[];
  error: string | null;
  clearError: () => void;
  schedule: (draft: ScheduledDraft) => Promise<ScheduledMessage | null>;
  update: (id: string, change: ScheduledChange) => Promise<boolean>;
  cancel: (id: string) => Promise<boolean>;
  sendNow: (id: string) => Promise<boolean>;
}

const byTime = (a: ScheduledMessage, b: ScheduledMessage) =>
  a.sendAt.getTime() - b.sendAt.getTime();

export function scheduledErrorMessage(error: unknown, creating = false): string {
  if (!(error instanceof ApiRequestError)) return "Não foi possível concluir. Tente de novo.";
  switch (error.code) {
    case "scheduled_limit_reached":
      return "Você já tem 100 mensagens agendadas. Envie ou exclua alguma antes de agendar outra.";
    case "scheduled_message_sending":
      return "Esta mensagem está sendo enviada agora.";
    case "malicious_url":
      return "A mensagem tem um link bloqueado por segurança.";
  }
  if (error.status === 404) {
    return creating
      ? "Um anexo ou a mensagem respondida não está mais disponível. Confira e agende de novo."
      : "Esta mensagem agendada não existe mais.";
  }
  if (error.status === 429) return "Muitas alterações seguidas. Tente de novo em instantes.";
  if (error.status === 400) {
    return creating
      ? "Confira o horário, de 1 minuto a 180 dias a partir de agora, e a mensagem respondida ou citada."
      : "Confira o horário: de 1 minuto a 180 dias a partir de agora.";
  }
  return "Não foi possível concluir. Tente de novo.";
}

function nextDueDelay(items: ScheduledMessage[], now: number): number | null {
  const next = items.find((item) => item.status !== "failed");
  if (!next) return null;
  return Math.min(Math.max(next.sendAt.getTime() - now + AFTER_DUE_MS, 1_000), MAX_TIMER_MS);
}

interface Snapshot {
  /** The conversation these items belong to; anything else reads as empty. */
  key: string;
  items: ScheduledMessage[];
  error: string | null;
}

export function useScheduledMessages(
  kind: ScheduledTargetKind,
  targetId: string,
): ScheduledMessages {
  const key = `${kind}:${targetId}`;
  const [data, setData] = useState<Snapshot>({ key, items: [], error: null });
  const [generation, setGeneration] = useState(0);
  const current = data.key === key ? data : { key, items: [], error: null };

  const reload = useCallback(() => setGeneration((n) => n + 1), []);
  /** Writes to this conversation's snapshot only, so a late answer for the one just left is dropped. */
  const patch = useCallback(
    (forKey: string, change: (snapshot: Snapshot) => Partial<Snapshot>) =>
      setData((prev) => {
        const base = prev.key === forKey ? prev : { key: forKey, items: [], error: null };
        return { ...base, ...change(base) };
      }),
    [],
  );

  useEffect(() => {
    if (!targetId) return;
    const controller = new AbortController();
    const forKey = `${kind}:${targetId}`;
    listScheduled(kind, targetId, controller.signal).then(
      (list) => patch(forKey, () => ({ items: [...list].sort(byTime) })),
      () => {
        // A failed read keeps what is on screen; the next trigger tries again.
      },
    );
    return () => controller.abort();
  }, [kind, targetId, generation, patch]);

  useEffect(() => {
    const delay = nextDueDelay(current.items, Date.now());
    if (delay === null) return;
    const timer = window.setTimeout(reload, delay);
    return () => window.clearTimeout(timer);
  }, [current.items, reload]);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") reload();
    };
    window.addEventListener("focus", reload);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", reload);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [reload]);

  /** Runs one change; a failure is shown and the list is read again. */
  const run = useCallback(
    async <T>(
      change: () => Promise<T>,
      apply: (result: T, items: ScheduledMessage[]) => ScheduledMessage[],
      creating = false,
    ) => {
      patch(key, () => ({ error: null }));
      try {
        const result = await change();
        patch(key, (snapshot) => ({ items: apply(result, snapshot.items) }));
        return true;
      } catch (err) {
        patch(key, () => ({ error: scheduledErrorMessage(err, creating) }));
        reload();
        return false;
      }
    },
    [key, patch, reload],
  );

  const schedule = useCallback(
    async (draft: ScheduledDraft) => {
      let created: ScheduledMessage | null = null;
      await run(
        () => createScheduled(kind, targetId, draft),
        (saved, items) => {
          created = saved;
          return [...items, saved].sort(byTime);
        },
        true,
      );
      return created;
    },
    [kind, targetId, run],
  );

  const update = useCallback(
    (id: string, change: ScheduledChange) =>
      run(
        () => updateScheduled(id, change),
        (saved, items) => items.map((item) => (item.id === id ? saved : item)).sort(byTime),
      ),
    [run],
  );

  const without = (id: string) => (_: unknown, items: ScheduledMessage[]) =>
    items.filter((item) => item.id !== id);
  const cancel = useCallback((id: string) => run(() => cancelScheduled(id), without(id)), [run]);
  const sendNow = useCallback((id: string) => run(() => sendScheduledNow(id), without(id)), [run]);

  const clearError = useCallback(() => patch(key, () => ({ error: null })), [key, patch]);
  return {
    items: current.items,
    error: current.error,
    clearError,
    schedule,
    update,
    cancel,
    sendNow,
  };
}
