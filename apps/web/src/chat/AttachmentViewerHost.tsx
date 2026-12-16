/**
 * Where attachment viewers live (issues #675 and #1199).
 *
 * A viewer opened from a message used to be rendered by that message's own
 * attachment list, which unmounted when timeline virtualization recycled the
 * row. Hosting a single discriminated ActiveViewer state above the list keeps
 * the unified fullscreen shell alive across virtualization and restores focus
 * cleanly on close.
 *
 * Authorization is untouched: every viewer fetches through the same
 * authenticated client, and file-service re-checks membership and the scan
 * gate on every request.
 */

import { useContext, useMemo, useState, type ReactNode } from "react";

import AttachmentLightbox from "./AttachmentLightbox";
import DocumentPreviewViewer from "./DocumentPreviewViewer";
import { AttachmentViewerContext, type AttachmentViewerApi } from "./attachmentViewer";
import type { ChannelAttachment } from "./chatTypes";

type ActiveViewer =
  | {
      kind: "image";
      attachment: ChannelAttachment;
      trigger: HTMLButtonElement;
      blob: Blob;
      isOriginal: boolean;
    }
  | {
      kind: "document";
      attachment: ChannelAttachment;
      trigger: HTMLButtonElement;
    };

/**
 * Returns focus where it came from, or to a predictable place when that control
 * no longer exists.
 */
function returnFocus(trigger: HTMLElement, fallback?: () => void): void {
  if (trigger.isConnected) {
    trigger.focus();
    return;
  }
  fallback?.();
}

export default function AttachmentViewerHost({
  children,
  onFocusFallback,
}: {
  children: ReactNode;
  /** Where focus goes when the control that opened a viewer is gone. */
  onFocusFallback?: () => void;
}) {
  const ambient = useContext(AttachmentViewerContext);
  const [active, setActive] = useState<ActiveViewer | null>(null);

  const api = useMemo<AttachmentViewerApi>(
    () => ({
      openImage: (attachment, payload) =>
        setActive({
          kind: "image",
          attachment,
          trigger: payload.trigger,
          blob: payload.blob,
          isOriginal: payload.isOriginal,
        }),
      openDocument: (attachment, trigger) => setActive({ kind: "document", attachment, trigger }),
    }),
    [],
  );

  // An outer host already owns the viewer; this inner host steps aside.
  if (ambient) return <>{children}</>;

  function closeActive() {
    if (!active) return;
    returnFocus(active.trigger, onFocusFallback);
    setActive(null);
  }

  return (
    <AttachmentViewerContext.Provider value={api}>
      {children}
      {active?.kind === "image" && (
        <AttachmentLightbox
          attachment={active.attachment}
          inlineBlob={active.blob}
          inlineIsOriginal={active.isOriginal}
          onClose={closeActive}
        />
      )}
      {active?.kind === "document" && (
        <DocumentPreviewViewer attachment={active.attachment} onClose={closeActive} />
      )}
    </AttachmentViewerContext.Provider>
  );
}
