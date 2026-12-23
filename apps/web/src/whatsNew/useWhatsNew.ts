import { useEffect, useRef, useState } from "react";

import { claimWhatsNew } from "./whatsNewApi";
import { LATEST_WHATS_NEW_SEQ } from "./whatsNewEdition";
import { rememberSettledWhatsNew, settledWhatsNewSeq } from "./whatsNewSeen";

/**
 * Whether to show the newest What's New edition now (issue #1362).
 *
 * Claims the edition once per person and page load, and only while `ready`
 * (signed in, nothing more urgent on screen). The server's answer is final:
 * show=true opens the dialog here and nowhere else; show=false means another
 * device or an earlier visit already showed it. A failed claim shows nothing
 * and is retried on the next load — showing an edition twice is worse than
 * showing it one visit late.
 */
export function useWhatsNew(
  userId: string | null,
  ready: boolean,
): {
  open: boolean;
  close: () => void;
} {
  const [open, setOpen] = useState(false);
  const claimedFor = useRef<string | null>(null);

  useEffect(() => {
    if (!userId || !ready || claimedFor.current === userId) return;
    if (settledWhatsNewSeq(userId) >= LATEST_WHATS_NEW_SEQ) return;
    // One claim per person and page load, also under StrictMode's double
    // effect: the ref, not an effect cleanup, owns that guarantee, so the
    // answer is never dropped by a remount that happened while it travelled.
    claimedFor.current = userId;
    claimWhatsNew(LATEST_WHATS_NEW_SEQ).then(
      (show) => {
        rememberSettledWhatsNew(userId, LATEST_WHATS_NEW_SEQ);
        if (show) setOpen(true);
      },
      () => {
        // Not settled: the next page load claims again.
        claimedFor.current = null;
      },
    );
  }, [userId, ready]);

  return { open, close: () => setOpen(false) };
}
