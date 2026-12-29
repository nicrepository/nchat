import { useOutletContext, useParams } from "react-router";

import { StateNotice } from "../redesign/StateNotice";
import { useAppearance } from "../redesign/useAppearance";
import type { ChatOutletContext } from "./ChatShell";

import "./ChatPlaceholder.css";

interface Props {
  type?: "channel" | "dm";
}

/** The redesign's home: nothing open yet, and the way to start (issue #1389). */
function EmptyHome() {
  const context = useOutletContext<ChatOutletContext | null>();
  return (
    <StateNotice
      icon="chat_bubble"
      title="Comece uma conversa"
      testId="chat-placeholder"
      action={
        <button
          type="button"
          className="state-notice__action"
          // Ready only with the list: the dialog needs to know whose workspace it is.
          disabled={!context?.workspaceId}
          onClick={(event) => context?.startConversation?.(event.currentTarget)}
        >
          <span className="material-symbols-outlined" aria-hidden="true">
            add
          </span>
          Nova conversa
        </button>
      }
    >
      Escolha uma conversa na lista ou fale com alguém da equipe.
    </StateNotice>
  );
}

export default function ChatPlaceholder({ type }: Props) {
  const { id } = useParams<{ id?: string }>();
  const { redesign } = useAppearance();

  const label =
    type === "channel"
      ? `#${id ?? ""}`
      : type === "dm"
        ? (id ?? "").replace(/-/g, " ")
        : "Selecione um canal ou mensagem direta";

  if (redesign && !type) return <EmptyHome />;

  return (
    <div className="chat-placeholder" data-testid="chat-placeholder">
      <div className="chat-placeholder__icon" aria-hidden="true">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
      </div>
      <h2 className="chat-placeholder__title">{label}</h2>
      <p className="chat-placeholder__sub">
        {type
          ? "As mensagens aparecerão aqui em breve."
          : "Escolha um canal ou uma conversa na barra lateral para começar."}
      </p>
    </div>
  );
}
