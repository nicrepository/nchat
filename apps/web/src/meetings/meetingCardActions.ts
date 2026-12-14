import { createContext, useContext } from "react";

/**
 * What a meeting card can ask its host to do (issue #1057). The card owns when
 * an action is offered — a readable meeting for Detalhes, its time window for
 * Entrar — and never what it does: the details surface (#1058) and the
 * authorized join (#1060) provide these. An action nobody provides is not
 * rendered, so a card never shows a button that cannot work.
 */
export interface MeetingCardActions {
  openDetails?: (meetingId: string) => void;
  join?: (meetingId: string) => void;
}

const NO_ACTIONS: MeetingCardActions = {};

export const MeetingCardActionsContext = createContext<MeetingCardActions>(NO_ACTIONS);

export function useMeetingCardActions(): MeetingCardActions {
  return useContext(MeetingCardActionsContext);
}
