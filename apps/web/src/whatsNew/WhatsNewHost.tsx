import { lazy, Suspense } from "react";

import { useOptionalCallSession } from "../calls/CallSessionProvider";
import { useSelfProfile } from "../profile/selfProfile";
import { useWhatsNew } from "./useWhatsNew";

// Content and media load only for the person about to see them.
const WhatsNewDialog = lazy(() => import("./WhatsNewDialog"));

/**
 * Decides when What's New may appear (issue #1362): once signed in and the
 * profile is known, and never over a call — the claim waits until the person
 * is back to the app with nothing more urgent on screen.
 */
export function WhatsNewHost() {
  const self = useSelfProfile();
  // The app always mounts the shell inside the call session; without one (a
  // shell rendered on its own) there is no way to tell a call is on, so nothing
  // is claimed.
  const callMode = useOptionalCallSession()?.presentation.mode;
  const userId = self.status === "ready" ? self.profile.id : null;
  const { open, close } = useWhatsNew(userId, callMode === "idle");

  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <WhatsNewDialog onClose={close} />
    </Suspense>
  );
}
