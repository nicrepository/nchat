import type { MessagePriorityIntent } from "../chat/messagePriority";

/**
 * Issue #1367: why the message on screen cannot be scheduled, if it cannot.
 * Each of these would otherwise be dropped silently from the scheduled copy.
 */
export function scheduleDisabledReason(state: {
  canSend: boolean;
  attachments: boolean;
  /** A reply being composed, and the state of a pending quote. */
  reply: unknown;
  reference: string;
  priority: MessagePriorityIntent;
}): string | undefined {
  if (state.attachments) return "Mensagens com anexos não podem ser agendadas";
  if (state.reply || state.reference !== "idle")
    return "Respostas e citações não podem ser agendadas";
  if (state.priority.acknowledgementRequired || state.priority.persistentNotifications) {
    return "Confirmação de leitura e lembretes não podem ser agendados";
  }
  return state.canSend ? undefined : "Escreva a mensagem para agendar";
}
