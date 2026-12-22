/**
 * AttachmentLightbox — enlarged image/GIF viewer hosted inside the unified
 * AttachmentViewerShell using ImageRenderer for fit-to-screen presentation
 * (issues #491, #1199, #1202).
 */

import { useEffect, useMemo, useState } from "react";

import "./AttachmentLightbox.css";
import AttachmentViewerShell from "./AttachmentViewerShell";
import ImageRenderer from "./ImageRenderer";
import { isGifAttachment } from "./attachmentImageRules";
import type { AttachmentViewerContextMeta } from "./attachmentViewerMeta";
import { useAttachmentBlobUrl } from "./useAttachmentBlobUrl";
import { usePrefersReducedMotion } from "./useReducedMotion";
import { fetchAttachmentContent } from "./filesApi";
import type { ChannelAttachment } from "./chatTypes";

interface AttachmentLightboxProps {
  attachment: ChannelAttachment;
  inlineBlob: Blob | null;
  inlineIsOriginal: boolean;
  context?: AttachmentViewerContextMeta;
  onClose: () => void;
}

export default function AttachmentLightbox({
  attachment,
  inlineBlob,
  inlineIsOriginal,
  context,
  onClose,
}: AttachmentLightboxProps) {
  const [userPlayedGif, setUserPlayedGif] = useState(false);
  const [failedInlineUrl, setFailedInlineUrl] = useState<string | null>(null);

  const inlineUrl = useMemo(
    () => (inlineBlob ? URL.createObjectURL(inlineBlob) : null),
    [inlineBlob],
  );
  useEffect(() => {
    if (!inlineUrl) return;
    return () => URL.revokeObjectURL(inlineUrl);
  }, [inlineUrl]);

  const gif = isGifAttachment(attachment);
  const reducedMotion = usePrefersReducedMotion();
  const withheldForMotion = gif && reducedMotion && !inlineIsOriginal && !userPlayedGif;
  const needsOriginal = !inlineIsOriginal && !withheldForMotion;

  const original = useAttachmentBlobUrl(attachment.id, needsOriginal, fetchAttachmentContent);
  const usableInlineUrl = inlineUrl && failedInlineUrl !== inlineUrl ? inlineUrl : null;
  const displayUrl = inlineIsOriginal ? usableInlineUrl : (original.url ?? usableInlineUrl);
  const originalUnavailable = !needsOriginal || original.failed;
  const inlineUnavailable = usableInlineUrl === null;
  const isLoading = displayUrl === null && !(originalUnavailable && inlineUnavailable);
  const errorMessage =
    displayUrl === null && originalUnavailable && inlineUnavailable
      ? "Não foi possível carregar a imagem."
      : null;

  function handleDecodeError() {
    if (!inlineIsOriginal && original.url && displayUrl === original.url) {
      original.onLoadError();
      return;
    }
    if (inlineUrl && displayUrl === inlineUrl) {
      setFailedInlineUrl(inlineUrl);
    }
  }

  const playButton = withheldForMotion ? (
    <button
      type="button"
      className="attachment-lightbox__play"
      onClick={() => setUserPlayedGif(true)}
    >
      Reproduzir animação
    </button>
  ) : null;

  return (
    <AttachmentViewerShell
      titleId={`attachment-lightbox-title-${attachment.id}`}
      title={attachment.filename}
      closeLabel="Fechar visualização ampliada"
      attachment={attachment}
      context={context}
      loading={isLoading}
      loadingLabel="Carregando imagem…"
      error={errorMessage}
      onClose={onClose}
    >
      {displayUrl && (
        <ImageRenderer
          src={displayUrl}
          alt={attachment.filename || "Imagem"}
          resetKey={attachment.id}
          overlay={playButton}
          onDecodeError={handleDecodeError}
        />
      )}
    </AttachmentViewerShell>
  );
}
