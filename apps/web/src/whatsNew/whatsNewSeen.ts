/**
 * This browser's memory of the newest What's New edition already settled for a
 * person (issue #1362).
 *
 * Only a shortcut: auth-service decides who sees an edition, and a claim it
 * answered — shown here or on another device — never needs repeating from this
 * browser. Losing it (private window, cleared storage) only costs one claim
 * that answers false.
 */
const KEY_PREFIX = "nchat.whatsNew.settled.";

export function settledWhatsNewSeq(userId: string): number {
  try {
    const value = Number(window.localStorage.getItem(KEY_PREFIX + userId));
    return Number.isInteger(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

export function rememberSettledWhatsNew(userId: string, seq: number): void {
  try {
    if (seq > settledWhatsNewSeq(userId))
      window.localStorage.setItem(KEY_PREFIX + userId, String(seq));
  } catch {
    // Storage refused (private mode, quota): the next load claims again.
  }
}
