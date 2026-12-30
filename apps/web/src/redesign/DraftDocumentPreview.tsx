import type { ReactNode } from "react";

import type { ChannelAttachment } from "../chat/chatTypes";
import { useAttachmentPreview } from "../chat/useAttachmentPreview";
import { useDraftAttachment } from "./useDraftAttachment";

/**
 * The first page of a document waiting to be sent (issue #1396). The server
 * makes it as soon as the scan approves the file, sent or not; this only asks
 * for it. Nothing here holds the send back.
 */
export function DraftDocumentPreview({
  attachment,
  fallback,
}: {
  attachment: ChannelAttachment;
  /** The icon of its type, while there is no page to show. */
  fallback: ReactNode;
}) {
  const { previewUrl, onLoadError } = useAttachmentPreview(useDraftAttachment(attachment));
  if (previewUrl === null) return fallback;
  return (
    <span className="composer-file__preview" aria-hidden="true">
      <img
        className="composer-file__image"
        src={previewUrl}
        alt=""
        onError={onLoadError}
        data-testid="composer-file-page"
      />
    </span>
  );
}
