import { useSyncExternalStore } from "react";

import { getSoundNotificationMode } from "../chat/soundPreference";
import {
  isNotificationSoundBlocked,
  playNotificationSound,
  subscribeNotificationSoundBlocked,
} from "./notificationSound";
import "./SoundUnlockNotice.css";

/**
 * Says so when the browser refused a notification sound (autoplay policy), and
 * turns the click that dismisses it into the gesture that unlocks audio.
 *
 * Shown only after a chime was actually refused and only while sounds are on:
 * nothing here guesses that sound might be blocked.
 */
export default function SoundUnlockNotice() {
  const blocked = useSyncExternalStore(
    subscribeNotificationSoundBlocked,
    isNotificationSoundBlocked,
    () => false,
  );
  if (!blocked || getSoundNotificationMode() === "off") return null;
  return (
    <div className="sound-unlock-notice" role="status">
      <span>O navegador bloqueou o som das notificações nesta aba.</span>
      <button
        type="button"
        className="sound-unlock-notice__action"
        onClick={() => playNotificationSound("in-conversation")}
      >
        Ativar sons
      </button>
    </div>
  );
}
