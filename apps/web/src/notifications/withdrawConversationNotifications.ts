import { closeBrowserMessageNotification } from "../chat/browserNotification";

/**
 * Withdraws every notification this device still shows for a conversation the
 * reader has just read somewhere — this tab, another tab, another device
 * (conversation.read). A message that was read must stop calling for attention.
 *
 * Two kinds of notification can be on screen: the one this page raised itself,
 * and the ones the Service Worker raised from Web Push. The worker tags each of
 * its notifications with the conversation it belongs to (data.conversation,
 * "<kind>:<id>"); a notification without that tag is left alone rather than
 * guessed at. Best-effort: nothing here throws, and a device that cannot be
 * reached simply keeps its notification until the next one replaces it.
 */
export async function withdrawConversationNotifications(
  targetKind: "channel" | "dm",
  targetId: string,
): Promise<void> {
  closeBrowserMessageNotification(targetKind, targetId);
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    const shown = (await registration?.getNotifications()) ?? [];
    const conversation = `${targetKind}:${targetId}`;
    for (const notification of shown) {
      const data = notification.data as { conversation?: unknown } | null | undefined;
      if (data?.conversation === conversation) notification.close();
    }
  } catch {
    // No worker, no permission, or the platform refused: nothing to withdraw.
  }
}
