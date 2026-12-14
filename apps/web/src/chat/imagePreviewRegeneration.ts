import { regenerateDocumentPreview } from "./filesApi";

/**
 * Attachments this tab already asked to re-render (issue #1310). One request
 * per image per session: scrolling past the same old photo again, or another
 * card showing it, must not queue the work twice.
 */
const requested = new Set<string>();

/**
 * Asks the server once for a fresh render of an attachment's preview. Fire
 * and forget: the server decides, and a refusal changes nothing on screen.
 */
export function requestPreviewRegenerationOnce(attachmentId: string): void {
  if (requested.has(attachmentId)) return;
  requested.add(attachmentId);
  void regenerateDocumentPreview(attachmentId).catch(() => {});
}

/** Test seam: forget the requests made so far. */
export function resetPreviewRegenerationRequests(): void {
  requested.clear();
}
