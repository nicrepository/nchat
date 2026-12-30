import { useEffect, useState } from "react";

import type { ChannelAttachment } from "../chat/chatTypes";
import { fetchAttachment } from "../chat/filesApi";
import { isTransientAttachmentError } from "../chat/useAttachmentBlobUrl";
import { isPreviewWorkPending } from "../chat/useAttachmentPreview";

/**
 * How long to wait before each question about a preview still being made. A
 * scan and a page take seconds; past the last one, about two minutes in, the
 * icon stays.
 */
export const draftPreviewDelaysMs = [1_500, 3_000, 6_000, 12_000, 24_000, 30_000, 30_000];

/** The attachment as the server has it, asked again while its preview may still come. */
export function useDraftAttachment(uploaded: ChannelAttachment): ChannelAttachment {
  const [attachment, setAttachment] = useState(uploaded);
  const [asked, setAsked] = useState(0);
  const delay = isPreviewWorkPending(attachment) ? draftPreviewDelaysMs[asked] : undefined;

  useEffect(() => {
    if (delay === undefined) return;
    const leaving = new AbortController();
    const timer = window.setTimeout(() => {
      fetchAttachment(uploaded.id, leaving.signal)
        .then((current) => {
          if (leaving.signal.aborted) return;
          if (current) setAttachment(current);
          setAsked((count) => count + 1);
        })
        .catch((error: unknown) => {
          if (leaving.signal.aborted) return;
          // A refusal answers the same way every time: it was the last question.
          setAsked((count) =>
            isTransientAttachmentError(error) ? count + 1 : draftPreviewDelaysMs.length,
          );
        });
    }, delay);
    return () => {
      window.clearTimeout(timer);
      leaving.abort();
    };
  }, [uploaded.id, asked, delay]);

  return attachment;
}
