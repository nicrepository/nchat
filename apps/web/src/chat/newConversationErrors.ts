import { ApiRequestError } from "../lib/api";

/** What a refused "Nova conversa" says, by status alone: server detail is never shown. */
export function openErrorMessage(error: unknown): string {
  if (error instanceof ApiRequestError) {
    if (error.status === 403 || error.status === 404) {
      return "Esta pessoa não está disponível para mensagens.";
    }
    if (error.status === 409) return "A conversa mudou. Tente novamente.";
    if (error.status === 429) {
      return "Muitas solicitações em sequência. Aguarde um momento e tente novamente.";
    }
    if (error.status === 0) return "Sem conexão. Verifique sua rede e tente novamente.";
  }
  return "Não foi possível abrir a conversa. Tente novamente.";
}

/**
 * Group creation fails for reasons a 1:1 cannot have (an invalid participant
 * set, a rejected title), so it needs its own wording. Server detail is never
 * surfaced: the status code alone selects a generic message, and a participant
 * who is suspended, deleted, unknown or from another workspace all read the
 * same, because the server itself refuses to distinguish them.
 */
export function groupErrorMessage(error: unknown): string {
  if (error instanceof ApiRequestError) {
    if (error.status === 400) return "Revise as pessoas selecionadas e o nome do grupo.";
    if (error.status === 403 || error.status === 404) {
      return "Alguma pessoa selecionada não está disponível para conversar.";
    }
    if (error.status === 429) {
      return "Muitas solicitações em sequência. Aguarde um momento e tente novamente.";
    }
    if (error.status === 0) return "Sem conexão. Verifique sua rede e tente novamente.";
  }
  return "Não foi possível criar o grupo. Tente novamente.";
}
