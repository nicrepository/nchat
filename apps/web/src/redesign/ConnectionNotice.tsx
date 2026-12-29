import { useEffect, useRef } from "react";

import { retryConnection, useConnectionIssue, type ConnectionIssue } from "./connection";
import { useAppearance } from "./useAppearance";

const texts: Record<ConnectionIssue, string> = {
  reconnecting: "Sem conexão. Reconectando automaticamente…",
  failed: "Sem conexão com o servidor.",
  offline: "Sem internet. Reconectamos assim que ela voltar.",
  refused: "O servidor encerrou a conexão. Recarregue a página para continuar.",
};

/** The strip under the conversation's header while the connection is down (issue #1389). */
export function ConnectionNotice() {
  const { redesign } = useAppearance();
  const issue = useConnectionIssue();
  const strip = useRef<HTMLDivElement>(null);
  // On <html>, where a rule can read it without watching the whole page: a
  // :has() from there is looked at again for every message that scrolls in.
  useEffect(() => {
    document.documentElement.toggleAttribute("data-connection-issue", issue !== null);
    return () => document.documentElement.removeAttribute("data-connection-issue");
  }, [issue]);
  if (!redesign) return null;
  return (
    <div
      ref={strip}
      className="connection-notice"
      data-issue={issue ?? undefined}
      data-testid="connection-notice"
      tabIndex={-1}
    >
      {/* Always there, so a screen reader hears the text arrive and change. */}
      <p role="status">
        {issue && (
          <>
            <span className="material-symbols-outlined" aria-hidden="true">
              {issue === "reconnecting" ? "sync" : "cloud_off"}
            </span>
            {texts[issue]}
          </>
        )}
      </p>
      {issue === "failed" && (
        <button
          type="button"
          onClick={() => {
            // The button leaves with the answer; the strip keeps its place.
            strip.current?.focus();
            retryConnection();
          }}
        >
          Tentar agora
        </button>
      )}
    </div>
  );
}
