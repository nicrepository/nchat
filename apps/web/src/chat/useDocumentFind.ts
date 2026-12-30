import {
  type RefObject,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";

import { isViewerFindShortcut } from "../commands/shortcutManager";
import {
  findInDocument,
  hasDocumentText,
  indexDocumentText,
  type DocumentText,
  type DocumentTextMatch,
} from "./documentText";
import { fetchDocumentPreviewText } from "./filesApi";

/** What the search can answer, which is not always "found" or "not found". */
export type DocumentTextStatus = "absent" | "loading" | "failed" | "empty" | "ready";

const NO_MATCHES: DocumentTextMatch[] = [];

/** Loads the text of the open document. `available` comes from its manifest. */
export function useDocumentText(attachmentId: string, available: boolean) {
  const [text, setText] = useState<DocumentText | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!available) return;
    const controller = new AbortController();
    fetchDocumentPreviewText(attachmentId, controller.signal)
      .then((loaded) => {
        if (!controller.signal.aborted) setText(loaded);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [attachmentId, available, attempt]);

  const retry = useCallback(() => {
    setFailed(false);
    setAttempt((current) => current + 1);
  }, []);

  return { text, status: textStatus(available, text, failed), retry };
}

function textStatus(
  available: boolean,
  text: DocumentText | null,
  failed: boolean,
): DocumentTextStatus {
  if (!available) return "absent";
  if (text) return hasDocumentText(text) ? "ready" : "empty";
  return failed ? "failed" : "loading";
}

interface Search {
  query: string;
  /** The page being read when the query was typed: the first result is from there on. */
  fromPage: number;
  step: number;
}

export interface DocumentFind {
  open: boolean;
  query: string;
  matches: readonly DocumentTextMatch[];
  /** Index in `matches`, or -1. */
  position: number;
  show: () => void;
  close: () => void;
  search: (query: string) => void;
  move: (step: -1 | 1) => void;
}

function currentPosition(matches: readonly DocumentTextMatch[], { fromPage, step }: Search) {
  if (matches.length === 0) return -1;
  const first = Math.max(
    0,
    matches.findIndex((match) => match.page >= fromPage),
  );
  return (((first + step) % matches.length) + matches.length) % matches.length;
}

/**
 * Search inside the open document. The current match is derived from what was
 * typed, never stored, so it cannot point at a result that no longer exists.
 */
export function useDocumentFind(
  text: DocumentText | null,
  page: number,
  enabled: boolean,
  onReveal: (match: DocumentTextMatch) => void,
): { find: DocumentFind; inputRef: RefObject<HTMLInputElement | null> } {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState<Search>({ query: "", fromPage: 1, step: 0 });
  const inputRef = useRef<HTMLInputElement>(null);
  const openerRef = useRef<Element | null>(null);

  // Folding a whole document is only worth it once somebody searches it.
  const index = useMemo(() => (open && text ? indexDocumentText(text) : null), [open, text]);
  const matches = useMemo(
    () => (text && index ? findInDocument(text, index, search.query) : NO_MATCHES),
    [index, search.query, text],
  );
  const position = currentPosition(matches, search);

  const show = useCallback(() => {
    if (!inputRef.current) openerRef.current = document.activeElement;
    setOpen(true);
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const close = useCallback(() => {
    setOpen(false);
    if (openerRef.current instanceof HTMLElement) openerRef.current.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [open]);

  useEffect(() => {
    if (!enabled) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isViewerFindShortcut(event)) return;
      event.preventDefault();
      show();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [enabled, show]);

  const reveal = useEffectEvent(onReveal);
  const current = matches[position];
  useEffect(() => {
    if (current) reveal(current);
  }, [current]);

  const find: DocumentFind = {
    open,
    query: search.query,
    matches,
    position,
    show,
    close,
    search: (query) => setSearch({ query, fromPage: page, step: 0 }),
    move: (step) => setSearch((value) => ({ ...value, step: value.step + step })),
  };
  return { find, inputRef };
}
