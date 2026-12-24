/**
 * Issue #1367: the author's scheduled messages in one conversation, each with
 * what can be done to it. Every action happens inside its own row — no dialog
 * opens on top of this one.
 */
import { useId, useState } from "react";

import type { MentionTarget, MessageBodyFormat } from "../chat/chatTypes";
import { priorityLabels } from "../chat/messagePriority";
import RichTextRenderer from "../chat/RichTextRenderer";
import type { ScheduledFailure, ScheduledMessage } from "./scheduledApi";
import { ScheduledEditor } from "./ScheduledEditor";
import { ScheduledShell } from "./ScheduledShell";
import { SchedulePicker } from "./SchedulePicker";
import { capitalize, formatSendAt } from "./scheduleTimes";
import type { ScheduledMessages } from "./useScheduledMessages";

const failureText: Record<ScheduledFailure, string> = {
  no_access: "Não foi enviada: você não tem mais acesso a esta conversa.",
  invalid: "Não foi enviada: a conversa não aceitou a mensagem. Edite e reagende.",
  blocked_link: "Não foi enviada: ela tem um link bloqueado por segurança. Edite e reagende.",
  unavailable: "Não foi enviada: o envio falhou várias vezes. Reagende para tentar de novo.",
};

type Mode = "view" | "edit" | "reschedule" | "delete";

interface ItemProps {
  item: ScheduledMessage;
  now: Date;
  mentionTarget?: MentionTarget;
  scheduled: ScheduledMessages;
}

function ItemHeader({ item, now }: { item: ScheduledMessage; now: Date }) {
  const failed = item.status === "failed";
  return (
    <>
      <div className="scheduled-item__when">
        <span className="material-symbols-outlined" aria-hidden="true">
          {failed ? "error" : "schedule"}
        </span>
        <span className="scheduled-item__time">
          {failed
            ? `Era para ${formatSendAt(item.sendAt, now)}`
            : capitalize(formatSendAt(item.sendAt, now))}
        </span>
        {item.priority !== "standard" && (
          <span className={`scheduled-item__priority scheduled-item__priority--${item.priority}`}>
            {priorityLabels[item.priority]}
          </span>
        )}
        {item.status === "sending" && <span className="scheduled-item__sending">Enviando…</span>}
      </div>
      {item.failureReason && (
        <p className="scheduled-item__failure">{failureText[item.failureReason]}</p>
      )}
    </>
  );
}

function ItemActions({
  failed,
  busy,
  onSendNow,
  onMode,
}: {
  failed: boolean;
  busy: boolean;
  onSendNow: () => void;
  onMode: (mode: Mode) => void;
}) {
  return (
    <div className="scheduled-item__actions">
      {!failed && (
        <button
          type="button"
          className="schedule-btn schedule-btn--primary"
          disabled={busy}
          data-testid="scheduled-send-now"
          onClick={onSendNow}
        >
          <span className="material-symbols-outlined" aria-hidden="true">
            send
          </span>
          Enviar agora
        </button>
      )}
      <button
        type="button"
        className="schedule-btn"
        disabled={busy}
        onClick={() => onMode("reschedule")}
        data-testid="scheduled-reschedule"
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          update
        </span>
        Reagendar
      </button>
      <button
        type="button"
        className="schedule-btn"
        disabled={busy}
        onClick={() => onMode("edit")}
        data-testid="scheduled-edit"
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          edit
        </span>
        Editar
      </button>
      <button
        type="button"
        className="schedule-btn schedule-btn--quiet-danger"
        disabled={busy}
        onClick={() => onMode("delete")}
        data-testid="scheduled-delete"
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          delete
        </span>
        Excluir
      </button>
    </div>
  );
}

function DeleteConfirm({
  busy,
  onKeep,
  onDelete,
}: {
  busy: boolean;
  onKeep: () => void;
  onDelete: () => void;
}) {
  return (
    <div className="scheduled-item__confirm" role="group" aria-label="Excluir mensagem agendada">
      <p>Excluir esta mensagem? Ela não será enviada.</p>
      <button type="button" className="schedule-btn" disabled={busy} onClick={onKeep}>
        Manter
      </button>
      <button
        type="button"
        className="schedule-btn schedule-btn--danger"
        disabled={busy}
        data-testid="scheduled-delete-confirm"
        onClick={onDelete}
      >
        Excluir
      </button>
    </div>
  );
}

function ScheduledItem({ item, now, mentionTarget, scheduled }: ItemProps) {
  const [mode, setMode] = useState<Mode>("view");
  const [busy, setBusy] = useState(false);
  const act = async (action: () => Promise<boolean>) => {
    setBusy(true);
    const ok = await action();
    setBusy(false);
    if (ok) setMode("view");
  };
  const draft = (
    change: Partial<Pick<ScheduledMessage, "bodyText" | "bodyFormat" | "sendAt">>,
  ) => ({
    bodyText: item.bodyText,
    bodyFormat: item.bodyFormat,
    priority: item.priority,
    sendAt: item.sendAt,
    ...change,
  });
  const view = () => setMode("view");

  return (
    <li
      className={`scheduled-item${item.status === "failed" ? " scheduled-item--failed" : ""}`}
      data-testid={`scheduled-item-${item.id}`}
    >
      <ItemHeader item={item} now={now} />
      {mode === "edit" ? (
        <ScheduledEditor
          item={item}
          mentionTarget={mentionTarget}
          onCancel={view}
          onSave={async (bodyText, bodyFormat) => {
            const ok = await scheduled.update(item.id, draft({ bodyText, bodyFormat }));
            if (ok) view();
            return ok;
          }}
        />
      ) : (
        <div className="scheduled-item__body">
          <RichTextRenderer
            text={item.bodyText}
            bodyFormat={item.bodyFormat as MessageBodyFormat}
          />
        </div>
      )}
      {mode === "reschedule" && (
        <div className="scheduled-item__reschedule">
          <SchedulePicker
            now={now}
            initial={item.sendAt}
            confirmLabel="Reagendar"
            busy={busy}
            onCancel={view}
            onPick={(sendAt) => void act(() => scheduled.update(item.id, draft({ sendAt })))}
          />
        </div>
      )}
      {mode === "delete" && (
        <DeleteConfirm
          busy={busy}
          onKeep={view}
          onDelete={() => void act(() => scheduled.cancel(item.id))}
        />
      )}
      {mode === "view" && item.status !== "sending" && (
        <ItemActions
          failed={item.status === "failed"}
          busy={busy}
          onMode={setMode}
          onSendNow={() => void act(() => scheduled.sendNow(item.id))}
        />
      )}
    </li>
  );
}

export interface ScheduledPanelProps {
  conversationName: string;
  mentionTarget?: MentionTarget;
  scheduled: ScheduledMessages;
  onClose: () => void;
}

export function ScheduledPanel({
  conversationName,
  mentionTarget,
  scheduled,
  onClose,
}: ScheduledPanelProps) {
  const titleId = useId();
  const [now] = useState(() => new Date());
  const count = scheduled.items.length;
  return (
    <ScheduledShell
      labelledBy={titleId}
      onClose={onClose}
      className="scheduled-panel"
      testId="scheduled-panel"
    >
      <header className="scheduled-panel__header">
        <div>
          <h2 id={titleId} className="scheduled-shell__title">
            Mensagens agendadas
          </h2>
          <p className="scheduled-panel__subtitle">
            Em {conversationName}. Só você vê estas mensagens até elas serem enviadas.
          </p>
        </div>
        <button
          type="button"
          className="scheduled-panel__close"
          aria-label="Fechar mensagens agendadas"
          onClick={onClose}
        >
          <span className="material-symbols-outlined" aria-hidden="true">
            close
          </span>
        </button>
      </header>
      {scheduled.error && (
        <p className="scheduled-panel__error" role="alert">
          {scheduled.error}
        </p>
      )}
      {count === 0 ? (
        <p className="scheduled-panel__empty">Nada agendado nesta conversa.</p>
      ) : (
        <ul
          className="scheduled-panel__list"
          aria-label={`${count} ${count === 1 ? "mensagem agendada" : "mensagens agendadas"}`}
        >
          {scheduled.items.map((item) => (
            <ScheduledItem
              key={item.id}
              item={item}
              now={now}
              mentionTarget={mentionTarget}
              scheduled={scheduled}
            />
          ))}
        </ul>
      )}
    </ScheduledShell>
  );
}
