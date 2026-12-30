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

import AttachmentFallbackViewer from "./AttachmentFallbackViewer";
import AttachmentLightbox from "./AttachmentLightbox";
import AttachmentTextViewer from "./AttachmentTextViewer";
import DocumentPreviewViewer from "./DocumentPreviewViewer";
import { readsAsText } from "./attachmentDocumentRules";
import { AttachmentViewerContext, type AttachmentViewerApi } from "./attachmentViewer";
import type { AttachmentViewerContextMeta } from "./attachmentViewerMeta";
import type { ChannelAttachment } from "./chatTypes";

type ActiveViewer =
  | {
      kind: "image";
      attachment: ChannelAttachment;
      trigger: HTMLButtonElement;
      blob: Blob | null;
      isOriginal: boolean;
      messageImages?: readonly ChannelAttachment[];
      context?: AttachmentViewerContextMeta;
    }
  | {
      kind: "document";
      attachment: ChannelAttachment;
      trigger: HTMLButtonElement;
      context?: AttachmentViewerContextMeta;
    }
  | {
      kind: "fallback";
      attachment: ChannelAttachment;
      trigger: HTMLButtonElement;
      context?: AttachmentViewerContextMeta;
    };

function mergeViewerContext(
  hostConversationLabel: string | undefined,
  hostWorkspaceId: string | undefined,
  caller: AttachmentViewerContextMeta | undefined,
): AttachmentViewerContextMeta | undefined {
  if (!hostConversationLabel && !hostWorkspaceId && !caller) return undefined;
  return {
    ...caller,
    conversationLabel: caller?.conversationLabel ?? hostConversationLabel,
    workspaceId: caller?.workspaceId ?? hostWorkspaceId,
  };
}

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
  conversationLabel,
  workspaceId,
}: {
  children: ReactNode;
  /** Where focus goes when the control that opened a viewer is gone. */
  onFocusFallback?: () => void;
  /** Default conversation label applied when a caller omits its own. */
  conversationLabel?: string;
  /** Default workspace ID used to render deterministic sender avatars. */
  workspaceId?: string;
}) {
  const ambient = useContext(AttachmentViewerContext);
  const [active, setActive] = useState<ActiveViewer | null>(null);

  const api = useMemo<AttachmentViewerApi>(
    () => ({
      openImage: (attachment, payload, context, messageImages) =>
        setActive({
          kind: "image",
          attachment,
          trigger: payload.trigger,
          blob: payload.blob,
          isOriginal: payload.isOriginal,
          messageImages,
          context: mergeViewerContext(conversationLabel, workspaceId, context),
        }),
      openDocument: (attachment, trigger, context) =>
        setActive({
          kind: "document",
          attachment,
          trigger,
          context: mergeViewerContext(conversationLabel, workspaceId, context),
        }),
      openFallback: (attachment, trigger, context) =>
        setActive({
          kind: "fallback",
          attachment,
          trigger,
          context: mergeViewerContext(conversationLabel, workspaceId, context),
        }),
    }),
    [conversationLabel, workspaceId],
  );

  // An outer host already owns the viewer; this inner host steps aside.
  if (ambient) return <>{children}</>;

  function closeActive() {
    if (!active) return;
    returnFocus(active.trigger, onFocusFallback);
    setActive(null);
  }

  const DocumentViewer =
    active && readsAsText(active.attachment) ? AttachmentTextViewer : DocumentPreviewViewer;

  return (
    <AttachmentViewerContext.Provider value={api}>
      {children}
      {active?.kind === "image" && (
        <AttachmentLightbox
          attachment={active.attachment}
          key={active.attachment.id}
          messageImages={active.messageImages}
          inlineBlob={active.blob}
          inlineIsOriginal={active.isOriginal}
          context={active.context}
          onClose={closeActive}
        />
      )}
      {active?.kind === "document" && (
        <DocumentViewer
          key={active.attachment.id}
          attachment={active.attachment}
          context={active.context}
          onClose={closeActive}
        />
      )}
      {active?.kind === "fallback" && (
        <AttachmentFallbackViewer
          attachment={active.attachment}
          context={active.context}
          onClose={closeActive}
        />
      )}
    </AttachmentViewerContext.Provider>
  );
}
