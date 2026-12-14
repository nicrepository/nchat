import { useCallback, useEffect, useRef, useState } from "react";

import { meetingRoster } from "./meetingApi";
import type { MeetingRosterEntry } from "./meetingTypes";

export interface MeetingRosterState {
  status: "loading" | "ready" | "error";
  items: MeetingRosterEntry[];
  /** More pages exist; `loadMore` reads the next one. */
  hasMore: boolean;
  loadingMore: boolean;
}

const LOADING: MeetingRosterState = {
  status: "loading",
  items: [],
  hasMore: false,
  loadingMore: false,
};

/**
 * The meeting's roster, a page at a time (issue #1058). `revision` is what the
 * meeting read says about its roster; when it changes — someone joined, left or
 * answered — the list is read again from its first page and replaces the one
 * shown, so it never mixes pages of two different rosters. Closing the details aborts what is in flight.
 */
export function useMeetingRoster(meetingId: string, revision: string) {
  const [state, setState] = useState<MeetingRosterState>(LOADING);
  const cursor = useRef("");
  const controller = useRef<AbortController | null>(null);

  const read = useCallback(
    (after: string) => {
      controller.current?.abort();
      const current = new AbortController();
      controller.current = current;
      meetingRoster(meetingId, after, current.signal).then(
        (page) => {
          if (current.signal.aborted) return;
          cursor.current = page.next_cursor ?? "";
          setState((previous) => ({
            status: "ready",
            items: after ? [...previous.items, ...page.items] : page.items,
            hasMore: Boolean(page.next_cursor),
            loadingMore: false,
          }));
        },
        () => {
          if (current.signal.aborted) return;
          setState((previous) => ({ ...previous, status: "error", loadingMore: false }));
        },
      );
    },
    [meetingId],
  );

  // A changed roster is read again from its first page; until it arrives the
  // list on screen stays, rather than flashing back to loading.
  useEffect(() => {
    cursor.current = "";
    read("");
    return () => controller.current?.abort();
  }, [read, revision]);

  const loadMore = useCallback(() => {
    setState((previous) => ({ ...previous, loadingMore: true }));
    read(cursor.current);
  }, [read]);

  const retry = useCallback(() => {
    setState(LOADING);
    cursor.current = "";
    read("");
  }, [read]);

  return { ...state, loadMore, retry };
}
