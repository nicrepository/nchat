import { useEffect, useRef, useState } from "react";

import { fileIconFor, normalizeAttachmentMime } from "../chat/attachmentKinds";

const previewableTypes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const previewWidth = 320;

/** One picture decoded at a time: ten phone photos at once is what a phone cannot hold. */
let decoding: Promise<unknown> = Promise.resolve();

function decodeSmall(file: File, signal: AbortSignal): Promise<ImageBitmap | null> {
  const next = decoding.then(() =>
    signal.aborted
      ? null
      : createImageBitmap(file, { resizeWidth: previewWidth, resizeQuality: "medium" }),
  );
  decoding = next.catch(() => undefined);
  return next;
}

/**
 * A file the reader chose, before it is sent (issue #1385): the picture itself,
 * or the icon of its type. Drawn small on a canvas, so only the thumbnail stays
 * in memory and there is no object URL to revoke. What the browser cannot decode
 * as an image keeps the icon.
 */
export function LocalImagePreview({ file }: { file: File }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [shown, setShown] = useState<File | null>(null);
  const previewable = previewableTypes.has(normalizeAttachmentMime(file.type));

  useEffect(() => {
    if (!previewable) return;
    const leaving = new AbortController();
    decodeSmall(file, leaving.signal)
      .then((bitmap) => {
        const canvas = canvasRef.current;
        if (bitmap && canvas && !leaving.signal.aborted) {
          canvas.width = bitmap.width;
          // A very tall picture shows its top.
          canvas.height = Math.min(bitmap.height, previewWidth);
          canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
          setShown(file);
        }
        bitmap?.close();
      })
      .catch(() => undefined);
    return () => leaving.abort();
  }, [file, previewable]);

  return (
    <span className="composer-file__preview" aria-hidden="true">
      {previewable && (
        <canvas
          ref={canvasRef}
          className="composer-file__image"
          hidden={shown !== file}
          data-testid="composer-file-image"
        />
      )}
      {shown !== file && (
        <span className="material-symbols-outlined composer-file__icon">
          {fileIconFor(file.type)}
        </span>
      )}
    </span>
  );
}
