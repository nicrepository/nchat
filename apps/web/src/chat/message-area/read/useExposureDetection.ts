/**
 * Which messages were individually exposed to this reader (issue #1364, E4).
 *
 * A row counts once it has met every condition of the read cursor's own rule
 * for EXPOSURE_MS without a break: the page attended, the opening position
 * settled, the reader owning the scrollport, automatic reading not suspended
 * and enough of the row on screen (readVisibility). Losing any of them starts
 * that row again from zero.
 *
 * It answers a set, where the cursor answers a position: a message far behind
 * the cursor counts when it is shown, and nothing counts for being loaded or
 * for having been scrolled past.
 *
 * Without `exposure` it registers no listener, observer or timer, measures
 * nothing and keeps no id. It comes only with an access context from the
 * server's sidebar, which gives none while the capability or the policy is off.
 * The queue, the requests and their confirmation are exposureWriter's.
 *
 * Only mounted rows are measured, one timer serves them all, and nothing here
 * sets React state, so detection never re-renders the timeline.
 */

import { useEffect, useLayoutEffect, useMemo, useRef } from "react";

import type { Message } from "../../chatTypes";
import { isEligibleUnreadMessage } from "../../chatViewportState";
import { useLatestRef } from "../../messages/useLatestRef";
import type { ViewportCore } from "../viewport/useViewportCore";
import { isExposedEnough, pageIsAttended } from "./readVisibility";

export const EXPOSURE_MS = 500;

export interface ExposureCapability {
  /** Session and conversation. Another key forgets everything seen under this one. */
  contextKey: string;
  /**
   * Newly exposed messages; each id is reported once per context. Those it gives
   * back had no room: they count again once they have left the screen and returned.
   */
  onExposed: (messageIds: string[]) => string[] | void;
}

interface Input {
  core: ViewportCore;
  messages: Message[];
  currentUserId: string;
  /** Opening position settled and automatic reading not suspended. */
  enabled: boolean;
  exposure: ExposureCapability | undefined;
}

export function useExposureDetection({
  core,
  messages,
  currentUserId,
  enabled,
  exposure,
}: Input): void {
  const active = exposure !== undefined;
  const contextKey = exposure?.contextKey;
  const eligible = useMemo(
    () =>
      new Set(
        active
          ? messages
              .filter((m) => m.kind === "user" && isEligibleUnreadMessage(m, currentUserId))
              .map((m) => m.id)
          : [],
      ),
    [active, messages, currentUserId],
  );
  const latest = useLatestRef({ enabled, eligible, onExposed: exposure?.onExposed });
  const lookRef = useRef<(() => void) | null>(null);

  // Before the look on commit below, so that a new context starts in the same commit.
  useLayoutEffect(() => {
    const list = core.listRef.current;
    if (contextKey === undefined || !list) return;
    // Rows on screen and since when. The element is part of it: a row that was
    // unmounted and came back is another one.
    let showing = new Map<string, { element: Element; since: number }>();
    const reported = new Set<string>();
    const turnedAway = new Set<string>();
    let timer: number | undefined;
    let frame = 0;

    const look = () => {
      window.clearTimeout(timer);
      const { enabled, eligible, onExposed } = latest.current;
      const before = showing;
      showing = new Map();
      if (!enabled || !pageIsAttended()) return;
      if (core.ownsScrollport()) {
        // The end of a trip does not always come with a scroll or a commit.
        timer = window.setTimeout(look, EXPOSURE_MS);
        return;
      }
      const now = performance.now();
      const viewport = list.getBoundingClientRect();
      const exposed: string[] = [];
      let earliest = Infinity;
      for (const [id, element] of core.messageRefs.current) {
        if (reported.has(id) || !eligible.has(id)) continue;
        if (!isExposedEnough(element.getBoundingClientRect(), viewport)) {
          turnedAway.delete(id);
          continue;
        }
        if (turnedAway.has(id)) continue;
        const row = before.get(id);
        const since = row?.element === element ? row.since : now;
        if (now - since >= EXPOSURE_MS) {
          reported.add(id);
          exposed.push(id);
        } else {
          showing.set(id, { element, since });
          earliest = Math.min(earliest, since);
        }
      }
      if (showing.size > 0) timer = window.setTimeout(look, earliest + EXPOSURE_MS - now);
      for (const id of turnedAway) if (!core.messageRefs.current.has(id)) turnedAway.delete(id);
      if (exposed.length === 0) return;
      for (const id of onExposed?.(exposed) ?? []) {
        reported.delete(id);
        turnedAway.add(id);
      }
    };
    // A commit is not on screen yet: on a busy page the paint can come hundreds of
    // milliseconds later, and that wait is not exposure.
    const lookOnFrame = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(look);
    };
    // Attention changed hands: whatever the page says by now, there was a break.
    const restart = () => {
      window.clearTimeout(timer);
      showing.clear();
      lookOnFrame();
    };

    lookRef.current = lookOnFrame;
    const resized = new ResizeObserver(look);
    resized.observe(list);
    if (core.contentRef.current) resized.observe(core.contentRef.current);
    list.addEventListener("scroll", look, { passive: true });
    document.addEventListener("visibilitychange", restart);
    window.addEventListener("focus", restart);
    window.addEventListener("blur", restart);
    return () => {
      lookRef.current = null;
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      resized.disconnect();
      list.removeEventListener("scroll", look);
      document.removeEventListener("visibilitychange", restart);
      window.removeEventListener("focus", restart);
      window.removeEventListener("blur", restart);
    };
  }, [core, contextKey, latest]);

  // Rows come, go and change on a commit, and so do the conditions above.
  useEffect(() => lookRef.current?.());
}
