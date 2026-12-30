import { useCallback, useEffect, useState } from "react";

import type { DocumentSheet } from "./documentSheet";
import type { DocumentTextStatus } from "./useDocumentFind";
import { fetchDocumentPreviewSheet, type DocumentPreviewManifest } from "./filesApi";

type Loaded = Readonly<Record<number, DocumentSheet>>;

function firstMissing(loaded: Loaded, count: number): number | null {
  for (let page = 1; page <= count; page += 1) if (!loaded[page]) return page;
  return null;
}

/**
 * Loads the tab being read, and the others only once somebody searches the
 * workbook. One request at a time: the next thing missing is what is asked for.
 */
export function useDocumentSheets(
  { attachmentId, pageCount }: DocumentPreviewManifest,
  page: number,
) {
  const [loaded, setLoaded] = useState<Loaded>({});
  const [everything, setEverything] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const missing = firstMissing(loaded, pageCount);
  const wanted = !loaded[page] ? page : everything ? missing : null;

  useEffect(() => {
    if (wanted === null) return;
    const controller = new AbortController();
    fetchDocumentPreviewSheet(attachmentId, wanted, controller.signal)
      .then((sheet) => {
        if (!controller.signal.aborted) setLoaded((current) => ({ ...current, [wanted]: sheet }));
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => {
      controller.abort();
      setFailed(false);
    };
  }, [attachmentId, wanted, attempt]);

  const status: DocumentTextStatus = missing === null ? "ready" : failed ? "failed" : "loading";
  return {
    loaded,
    /** Of the whole workbook, for the search. */
    status,
    failed: failed && wanted === page,
    loadEverything: useCallback(() => setEverything(true), []),
    retry: useCallback(() => setAttempt((current) => current + 1), []),
  };
}
