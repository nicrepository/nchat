import { useCallback, useRef, useState } from "react";

import { updateMeeting } from "./meetingApi";
import {
  draftFromMeeting,
  isStaleMeetingVersion,
  meetingDetailsError,
  meetingPatch,
} from "./meetingDetailsModel";
import { refreshMeeting } from "./meetingRealtime";
import { validateMeeting } from "./meetingTime";
import type { MeetingDraft, MeetingErrors, MeetingSnapshot } from "./meetingTypes";

/**
 * - editing: the form is the reader's; nothing is being sent.
 * - saving: one PATCH is in flight; the form is locked and a second submit is
 *   ignored.
 * - conflict: the server refused the version the edit started from (412).
 *   The reader decides: apply their changes over the current version, or
 *   discard them. Their form is kept either way until they choose.
 * - error: any other refusal; the form is kept, unlocked.
 */
export type MeetingEditStage = "editing" | "saving" | "conflict" | "error";

export interface MeetingEdit {
  /** The draft the edit started from, read from `version`. */
  baseline: MeetingDraft;
  draft: MeetingDraft;
  version: number;
  stage: MeetingEditStage;
  errors: MeetingErrors;
  message: string;
}

/**
 * Editing one meeting from its details (issue #1058) through the Meeting API's
 * contract: the PATCH names the version it was based on and carries only the
 * fields the reader changed.
 */
export function useMeetingEditor(meeting: MeetingSnapshot | null, onSaved: () => void) {
  const [edit, setEdit] = useState<MeetingEdit | null>(null);
  const inFlight = useRef(false);

  const start = useCallback(() => {
    if (!meeting) return;
    const draft = draftFromMeeting(meeting);
    setEdit({
      baseline: draft,
      draft,
      version: meeting.version,
      stage: "editing",
      errors: {},
      message: "",
    });
  }, [meeting]);

  const change = useCallback(<K extends keyof MeetingDraft>(key: K, value: MeetingDraft[K]) => {
    setEdit(
      (current) =>
        current && {
          ...current,
          draft: changedDraft(current.draft, key, value),
          errors: { ...current.errors, [key === "customDuration" ? "duration" : key]: undefined },
        },
    );
  }, []);

  const send = useCallback(
    async (current: MeetingEdit, version: number) => {
      if (inFlight.current || !meeting) return;
      const patch = meetingPatch(current.baseline, current.draft);
      if (!Object.keys(patch).length) {
        setEdit(null);
        return;
      }
      inFlight.current = true;
      setEdit({ ...current, stage: "saving", message: "" });
      try {
        await updateMeeting(meeting.id, version, patch);
        refreshMeeting(meeting.id);
        setEdit(null);
        onSaved();
      } catch (error) {
        // The version sent is the one a conflict is about.
        setEdit({ ...current, version, ...failure(error) });
        if (isStaleMeetingVersion(error)) refreshMeeting(meeting.id);
      } finally {
        inFlight.current = false;
      }
    },
    [meeting, onSaved],
  );

  const save = useCallback(() => {
    if (!edit || edit.stage === "conflict") return;
    const errors = validateMeeting(edit.draft);
    if (Object.keys(errors).length) {
      setEdit({ ...edit, errors });
      return;
    }
    void send({ ...edit, errors: {} }, edit.version);
  }, [edit, send]);

  /** Apply the reader's changes over the meeting as it is now. */
  const overwrite = useCallback(() => {
    if (edit?.stage !== "conflict" || !meeting || meeting.version <= edit.version) return;
    void send(edit, meeting.version);
  }, [edit, meeting, send]);

  return {
    edit,
    start,
    change,
    save,
    overwrite,
    /** Drop the reader's changes; the details show the meeting as it is now. */
    stop: useCallback(() => setEdit(null), []),
    /** In a conflict, whether the current version has been read yet. */
    canOverwrite: edit?.stage === "conflict" && Boolean(meeting && meeting.version > edit.version),
    dirty: Boolean(edit && JSON.stringify(edit.draft) !== JSON.stringify(edit.baseline)),
  };
}

function failure(error: unknown): Pick<MeetingEdit, "stage" | "message"> {
  if (isStaleMeetingVersion(error))
    return {
      stage: "conflict",
      message:
        "Outra pessoa alterou esta reunião enquanto você editava. Você pode aplicar as suas alterações sobre a versão atual ou descartá-las.",
    };
  return { stage: "error", message: meetingDetailsError(error) };
}

/** A new civil start drops the chosen occurrence, as scheduling does. */
function changedDraft<K extends keyof MeetingDraft>(
  draft: MeetingDraft,
  key: K,
  value: MeetingDraft[K],
): MeetingDraft {
  const next = { ...draft, [key]: value };
  if (key === "date" || key === "time" || key === "timezone") next.occurrence = "";
  return next;
}
