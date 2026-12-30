import { useCallback, useMemo, useRef, useState } from "react";

import { AttachmentTextLines } from "./AttachmentTextLines";
import { DocumentFindBar } from "./DocumentFindBar";
import { DocumentReaderControls, DocumentReaderNotice } from "./DocumentReaderControls";
import {
  describeTextCut,
  describeTextSize,
  searchTextRows,
  type AttachmentText,
  type TextMatch,
} from "./attachmentText";
import { useDocumentFind } from "./useDocumentFind";
import { firstVisibleRow, useTextView } from "./useTextView";

/** Reads a text: its lines, the search, and how they are shown (issue #1212). */
export function AttachmentTextReader({ text }: { text: AttachmentText }) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const { view, change } = useTextView(scrollerRef);
  const setZoom = useCallback(
    (update: (zoom: number) => number) => change(({ zoom }) => ({ zoom: update(zoom) })),
    [change],
  );

  // The first result is from the line at the top on, wherever the search starts.
  const [readingLine, setReadingLine] = useState(1);
  const prepare = useMemo(() => () => searchTextRows(text.rows), [text]);
  const { find, inputRef, closeOnEscape } = useDocumentFind<TextMatch>({
    prepare,
    page: readingLine,
    onReveal: () =>
      scrollerRef.current?.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" }),
    onOpen: () => setReadingLine(Number(firstVisibleRow(scrollerRef.current)?.dataset.line ?? 1)),
  });
  const match = find.open ? find.matches[find.position] : undefined;
  const cut = describeTextCut(text);
  const foundNothing = find.query.trim() !== "" && !match;

  return (
    <div className="document-reader" onKeyDown={closeOnEscape}>
      {find.open && (
        <DocumentFindBar
          find={find}
          inputRef={inputRef}
          status="ready"
          place={match ? `linha ${match.page.toLocaleString("pt-BR")}` : ""}
          coverage={cut && foundNothing ? "A pesquisa vai só até a última linha mostrada." : null}
        />
      )}
      <AttachmentTextLines
        scrollerRef={scrollerRef}
        rows={text.rows}
        view={view}
        query={find.open ? find.query : ""}
        match={match}
      />
      {cut && <DocumentReaderNotice>{cut}</DocumentReaderNotice>}
      <div className="document-reader__bar document-reader__footer">
        <span className="document-reader__size">{!cut && describeTextSize(text)}</span>
        <DocumentReaderControls
          zoom={view.zoom}
          setZoom={setZoom}
          searching={find.open}
          onSearch={find.show}
        >
          <ToggleButton
            icon="wrap_text"
            label="Quebrar linhas longas"
            pressed={view.wrap}
            onToggle={() => change(({ wrap }) => ({ wrap: !wrap }))}
          />
          <ToggleButton
            icon="format_list_numbered"
            label="Numerar as linhas"
            pressed={view.numbers}
            onToggle={() => change(({ numbers }) => ({ numbers: !numbers }))}
          />
          <span className="attachment-viewer__divider" aria-hidden="true" />
        </DocumentReaderControls>
      </div>
    </div>
  );
}

interface ToggleButtonProps {
  icon: string;
  label: string;
  pressed: boolean;
  onToggle: () => void;
}

function ToggleButton({ icon, label, pressed, onToggle }: ToggleButtonProps) {
  return (
    <button
      type="button"
      className={
        pressed
          ? "attachment-viewer__icon-button attachment-viewer__icon-button--active"
          : "attachment-viewer__icon-button"
      }
      aria-label={label}
      aria-pressed={pressed}
      title={label}
      onClick={onToggle}
    >
      <span className="material-symbols-outlined" aria-hidden="true">
        {icon}
      </span>
    </button>
  );
}
