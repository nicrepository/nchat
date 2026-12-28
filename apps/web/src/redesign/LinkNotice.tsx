import type { Ref } from "react";

import { formatTime } from "../chat/messageDisplay";
import type { MessageLink } from "../chat/messageLinks";

export type LinkNoticeState = "unverified" | "checking" | "unanswered";

const TEXT: Record<LinkNoticeState, string> = {
  unverified:
    "A verificação de segurança não respondeu. Isso não quer dizer que ele seja perigoso, só que não temos a confirmação.",
  checking: "Consultando a verificação de segurança…",
  unanswered:
    "A verificação ainda não tem resposta para este link. Abra apenas se confiar em quem enviou.",
};

/**
 * What an unverified link asks before opening (issue #1386): where it leads and
 * who sent it, asking again as the main way out, and opening anyway as the quiet
 * one. It claims neither danger nor safety, and never opens or asks by itself.
 */
export function LinkNotice({
  titleId,
  descriptionId,
  link,
  sentBy,
  state,
  cancelRef,
  onClose,
  onRecheck,
}: {
  titleId: string;
  descriptionId: string;
  link: MessageLink;
  sentBy?: { name: string; at: string };
  state: LinkNoticeState;
  cancelRef: Ref<HTMLButtonElement>;
  onClose: () => void;
  onRecheck?: () => void;
}) {
  const checking = state === "checking";
  return (
    <>
      <div className="link-notice__head">
        <span className="material-symbols-outlined link-notice__icon" aria-hidden="true">
          {checking ? "shield" : "link"}
        </span>
        <div>
          <h2 id={titleId}>Este link ainda não foi verificado</h2>
          <p id={descriptionId} role="status">
            {TEXT[state]}
          </p>
        </div>
      </div>
      <div className="link-notice__target">
        <span>Você vai para</span>
        <strong data-testid="chat-link-interstitial-host">{link.hostname || link.url}</strong>
        <p>{link.url}</p>
      </div>
      {sentBy && (
        <p className="link-notice__sender">
          Enviado por {sentBy.name} às {formatTime(sentBy.at)}
        </p>
      )}
      <div className="link-interstitial__actions">
        <a
          className="link-interstitial__open"
          href={link.url}
          target="_blank"
          rel="noopener noreferrer"
          onClick={onClose}
        >
          Abrir mesmo assim
        </a>
        <button
          ref={cancelRef}
          type="button"
          className="link-interstitial__cancel"
          onClick={onClose}
        >
          Cancelar
        </button>
        {onRecheck && (
          <button
            type="button"
            className="link-interstitial__recheck"
            disabled={checking}
            onClick={onRecheck}
          >
            {checking ? "Verificando…" : "Verificar novamente"}
          </button>
        )}
      </div>
    </>
  );
}
