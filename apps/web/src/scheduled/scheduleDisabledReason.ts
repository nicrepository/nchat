/** Issue #1367: why the message on screen cannot be scheduled, if it cannot. */
export function scheduleDisabledReason(state: {
  canSend: boolean;
  /** A file still on its way, or one that failed: neither can be promised for later. */
  filesPending: boolean;
}): string | undefined {
  if (state.filesPending) return "Aguarde os anexos ou remova o que falhou para agendar";
  return state.canSend ? undefined : "Escreva a mensagem ou anexe um arquivo para agendar";
}
