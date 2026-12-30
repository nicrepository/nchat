import type { KeyboardEvent, ReactNode, RefObject } from "react";

import type { DocumentFind, DocumentTextStatus } from "./useDocumentFind";
import "./DocumentFindBar.css";

interface Props {
  find: DocumentFind;
  inputRef: RefObject<HTMLInputElement | null>;
  status: DocumentTextStatus;
  /** Where the current result is, for who cannot see it: "página 3". */
  place: string;
  /** What the search leaves out, when it does not cover the whole file. */
  coverage: string | null;
  /** For a text that is loaded apart, and may fail. */
  onRetry?: () => void;
}

const UNAVAILABLE: Record<Exclude<DocumentTextStatus, "ready">, string> = {
  loading: "Carregando o texto do documento…",
  absent: "A pesquisa não está disponível nesta visualização. Baixe o arquivo para pesquisar.",
  empty: "Este documento não tem texto para pesquisar. Ele pode ter sido digitalizado.",
  failed: "Não foi possível carregar o texto do documento.",
};

/**
 * "Pesquisar no documento" (issue #1208). When there is nothing to search it says
 * why, instead of answering that nothing was found.
 */
export function DocumentFindBar({ find, inputRef, status, place, coverage, onRetry }: Props) {
  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    find.move(event.shiftKey ? -1 : 1);
  }

  const noMatches = find.matches.length === 0;
  return (
    <div className="document-find" role="search" aria-label="Pesquisar no documento">
      <div className="document-find__row">
        <span className="document-find__icon material-symbols-outlined" aria-hidden="true">
          search
        </span>
        <input
          ref={inputRef}
          type="text"
          enterKeyHint="search"
          autoComplete="off"
          spellCheck={false}
          maxLength={200}
          className="document-find__input"
          aria-label="Pesquisar no documento"
          placeholder="Pesquisar no documento"
          value={find.query}
          onChange={(event) => find.search(event.target.value)}
          onKeyDown={handleKeyDown}
        />
        <span className="document-find__count" role="status" aria-atomic="true">
          {status === "ready" && find.query.trim() !== "" && (
            <FindCount find={find} place={place} />
          )}
        </span>
        <FindButton
          icon="keyboard_arrow_up"
          label="Resultado anterior"
          hint="Shift+Enter"
          disabled={noMatches}
          onClick={() => find.move(-1)}
        />
        <FindButton
          icon="keyboard_arrow_down"
          label="Próximo resultado"
          hint="Enter"
          disabled={noMatches}
          onClick={() => find.move(1)}
        />
        <FindButton icon="close" label="Fechar pesquisa" hint="Esc" onClick={find.close} />
      </div>
      <FindNote status={status} coverage={coverage} onRetry={onRetry} />
    </div>
  );
}

const formatCount = (count: number) => count.toLocaleString("pt-BR");

function FindCount({ find: { matches, position }, place }: Pick<Props, "find" | "place">) {
  if (position < 0) return "Nenhum resultado";
  return (
    <>
      {`${formatCount(position + 1)} de ${formatCount(matches.length)}`}
      <span className="document-find__sr-only">{`, ${place}`}</span>
    </>
  );
}

function FindNote({ status, coverage, onRetry }: Pick<Props, "status" | "coverage" | "onRetry">) {
  if (status === "ready") return coverage && <Note icon="info">{coverage}</Note>;
  return (
    <Note icon={status === "failed" ? "error" : "info"}>
      {UNAVAILABLE[status]}
      {status === "failed" && (
        <button type="button" className="document-find__retry" onClick={onRetry}>
          Tentar novamente
        </button>
      )}
    </Note>
  );
}

function Note({ icon, children }: { icon: string; children: ReactNode }) {
  return (
    <p className="document-find__note" role="status">
      <span className="material-symbols-outlined" aria-hidden="true">
        {icon}
      </span>
      <span>{children}</span>
    </p>
  );
}

interface FindButtonProps {
  icon: string;
  label: string;
  hint: string;
  disabled?: boolean;
  onClick: () => void;
}

function FindButton({ icon, label, hint, disabled = false, onClick }: FindButtonProps) {
  return (
    <button
      type="button"
      className="document-find__button"
      aria-label={label}
      title={`${label} (${hint})`}
      disabled={disabled}
      onClick={onClick}
    >
      <span className="material-symbols-outlined" aria-hidden="true">
        {icon}
      </span>
    </button>
  );
}
