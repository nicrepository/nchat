import { useEffect, useRef, type SubmitEvent } from "react";

import MeetingFields from "./MeetingFields";
import { canMeeting } from "./meetingDetailsModel";
import { validateMeeting } from "./meetingTime";
import { useFocusOnMount } from "./useFocusOnMount";
import type { MeetingSnapshot } from "./meetingTypes";
import type { useMeetingEditor } from "./useMeetingEditor";

type Editor = ReturnType<typeof useMeetingEditor>;

/**
 * The edit form of the details (issue #1058): the scheduling fields over the
 * meeting as it was when the edit started. A refusal never clears it; a
 * conflict asks the reader what to do with it.
 */
export default function MeetingEditForm({
  meeting,
  editor,
  leaving,
  onRequestLeave,
  onLeave,
  onStay,
}: Readonly<{
  meeting: MeetingSnapshot;
  editor: Editor;
  /** The reader asked to leave with changes; confirm before dropping them. */
  leaving: boolean;
  /** "Cancelar edição": leaves at once, or asks first when there are changes. */
  onRequestLeave: () => void;
  onLeave: () => void;
  onStay: () => void;
}>) {
  const form = useRef<HTMLFormElement>(null);
  const edit = editor.edit;
  useEffect(() => {
    form.current?.querySelector<HTMLElement>("#meeting-title")?.focus();
  }, []);
  if (!edit) return null;
  const saving = edit.stage === "saving";
  const { draft } = edit;
  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    focusFirstInvalid(form.current, validateMeeting(draft), draft.duration);
    editor.save();
  }
  return (
    <form ref={form} noValidate onSubmit={submit} aria-label="Editar reunião">
      <div className="meeting-content">
        <fieldset disabled={saving || edit.stage === "conflict"} aria-busy={saving}>
          <legend className="meeting-sr-only">Dados da reunião</legend>
          <MeetingFields
            draft={edit.draft}
            errors={edit.errors}
            change={editor.change}
            joinPolicyLocked={!canMeeting(meeting, "meeting:change_join_policy")}
          />
        </fieldset>
        {edit.message && (
          <p role="alert" className="meeting-details__alert">
            {edit.message}
          </p>
        )}
        {leaving && <DiscardConfirm onLeave={onLeave} onStay={onStay} />}
      </div>
      <footer>
        <div className="meeting-actions">
          {edit.stage === "conflict" ? (
            <ConflictActions editor={editor} onDiscard={onLeave} />
          ) : (
            <>
              <button type="button" disabled={saving} onClick={onRequestLeave}>
                Cancelar edição
              </button>
              <button
                className="meeting-primary"
                type="submit"
                disabled={saving}
                aria-busy={saving}
              >
                {saving ? "Salvando…" : "Salvar alterações"}
              </button>
            </>
          )}
        </div>
      </footer>
    </form>
  );
}

function DiscardConfirm({
  onLeave,
  onStay,
}: Readonly<{ onLeave: () => void; onStay: () => void }>) {
  const region = useFocusOnMount<HTMLDivElement>();
  return (
    <div role="alert" className="meeting-discard" tabIndex={-1} ref={region}>
      <p>Descartar as alterações desta edição?</p>
      <button type="button" onClick={onStay}>
        Continuar editando
      </button>
      <button type="button" onClick={onLeave}>
        Descartar alterações
      </button>
    </div>
  );
}

function ConflictActions({
  editor,
  onDiscard,
}: Readonly<{ editor: Editor; onDiscard: () => void }>) {
  return (
    <>
      <button type="button" onClick={onDiscard}>
        Descartar minhas alterações
      </button>
      <button
        className="meeting-primary"
        type="button"
        disabled={!editor.canOverwrite}
        aria-busy={!editor.canOverwrite}
        onClick={editor.overwrite}
      >
        {editor.canOverwrite ? "Salvar mesmo assim" : "Carregando a versão atual…"}
      </button>
    </>
  );
}

/** On submit, focus goes to the first invalid field, as in scheduling. */
function focusFirstInvalid(
  form: HTMLFormElement | null,
  errors: ReturnType<typeof validateMeeting>,
  duration: string,
) {
  const field = Object.keys(errors)[0];
  if (!field) return;
  const id = field === "duration" && duration === "custom" ? "customDuration" : field;
  form?.querySelector<HTMLElement>(`#meeting-${id}`)?.focus();
}
