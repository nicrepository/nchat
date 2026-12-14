import type { useMeetingCancellation } from "./useMeetingCancellation";
import { useFocusOnMount } from "./useFocusOnMount";

/**
 * The explicit confirmation a cancellation needs (issue #1058). It says what
 * happens — the meeting stays in the conversation's history, marked cancelled —
 * and takes focus, so a keyboard reader lands on the decision.
 */
export default function MeetingCancelConfirm({
  title,
  cancellation,
}: Readonly<{ title: string; cancellation: ReturnType<typeof useMeetingCancellation> }>) {
  const { busy, refreshing, message } = cancellation;
  const region = useFocusOnMount<HTMLDivElement>();
  return (
    <div
      role="alertdialog"
      aria-modal="false"
      aria-labelledby="meeting-cancel-heading"
      aria-describedby="meeting-cancel-description"
      className="meeting-discard meeting-details__confirm"
      tabIndex={-1}
      ref={region}
    >
      <h3 id="meeting-cancel-heading">Cancelar a reunião “{title}”?</h3>
      <p id="meeting-cancel-description">
        Quem participa verá a reunião como cancelada. Ela continua no histórico da conversa e não
        pode ser reativada.
      </p>
      {message && (
        <p role="alert" className="meeting-details__alert">
          {message}
        </p>
      )}
      <div className="meeting-actions">
        <button type="button" disabled={busy} onClick={cancellation.dismiss}>
          Manter reunião
        </button>
        <button
          type="button"
          className="meeting-danger"
          disabled={busy || refreshing}
          aria-busy={busy || refreshing}
          onClick={() => void cancellation.confirm()}
        >
          {confirmLabel(busy, refreshing)}
        </button>
      </div>
    </div>
  );
}

function confirmLabel(busy: boolean, refreshing: boolean): string {
  if (busy) return "Cancelando…";
  if (refreshing) return "Carregando a versão atual…";
  return "Cancelar reunião";
}
