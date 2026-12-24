/**
 * Issue #1367: the line above the composer that says what is waiting to go out
 * in this conversation, and opens the list.
 */
import "./scheduled.css";
import { lazy, Suspense, useState } from "react";

import type { MentionTarget } from "../chat/chatTypes";
import { formatSendAt } from "./scheduleTimes";
import type { ScheduledMessages } from "./useScheduledMessages";

const ScheduledPanel = lazy(() =>
  import("./ScheduledPanel").then((m) => ({ default: m.ScheduledPanel })),
);

export interface ScheduledStripProps {
  conversationName: string;
  mentionTarget?: MentionTarget;
  scheduled: ScheduledMessages;
}

function summary(
  scheduled: ScheduledMessages,
  now: Date,
): { text: string; failed: boolean } | null {
  const failed = scheduled.items.filter((item) => item.status === "failed").length;
  if (failed > 0) {
    return {
      failed: true,
      text:
        failed === 1
          ? "1 mensagem agendada não foi enviada."
          : `${failed} mensagens agendadas não foram enviadas.`,
    };
  }
  const count = scheduled.items.length;
  if (count === 0) return null;
  const next = formatSendAt(scheduled.items[0].sendAt, now);
  return {
    failed: false,
    text:
      count === 1
        ? `Mensagem agendada para ${next}.`
        : `${count} mensagens agendadas. A próxima sai ${next}.`,
  };
}

export function ScheduledStrip({
  conversationName,
  mentionTarget,
  scheduled,
}: ScheduledStripProps) {
  const [open, setOpen] = useState(false);
  const line = summary(scheduled, new Date());
  return (
    <>
      {scheduled.error && !open && (
        <div className="scheduled-strip scheduled-strip--failed" role="alert">
          <span className="material-symbols-outlined" aria-hidden="true">
            error
          </span>
          <span className="scheduled-strip__text">{scheduled.error}</span>
          <button type="button" className="scheduled-strip__action" onClick={scheduled.clearError}>
            Fechar
          </button>
        </div>
      )}
      {line && (
        <div
          className={`scheduled-strip${line.failed ? " scheduled-strip--failed" : ""}`}
          data-testid="scheduled-strip"
          aria-live="polite"
        >
          <span className="material-symbols-outlined" aria-hidden="true">
            {line.failed ? "schedule_send" : "schedule"}
          </span>
          <span className="scheduled-strip__text">{line.text}</span>
          <button
            type="button"
            className="scheduled-strip__action"
            aria-haspopup="dialog"
            data-testid="scheduled-strip-open"
            onClick={() => setOpen(true)}
          >
            {scheduled.items.length === 1 ? "Ver" : "Ver todas"}
          </button>
        </div>
      )}
      {open && (
        <Suspense fallback={null}>
          <ScheduledPanel
            conversationName={conversationName}
            mentionTarget={mentionTarget}
            scheduled={scheduled}
            onClose={() => {
              scheduled.clearError();
              setOpen(false);
            }}
          />
        </Suspense>
      )}
    </>
  );
}
