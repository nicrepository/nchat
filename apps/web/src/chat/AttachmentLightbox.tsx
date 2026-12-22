/**
 * AttachmentLightbox — enlarged image/GIF viewer hosted inside the unified
 * AttachmentViewerShell (issues #491 and #1199).
 */

import { useEffect, useMemo, useState } from "react";

import "./AttachmentLightbox.css";
import AttachmentViewerShell from "./AttachmentViewerShell";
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
  const displayUrl = inlineIsOriginal ? inlineUrl : (original.url ?? inlineUrl);
  const isLoading = displayUrl === null && !original.failed;
  const errorMessage =
    displayUrl === null && original.failed ? "Não foi possível carregar a imagem." : null;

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
      <div className="attachment-lightbox__body">
        {displayUrl && <img className="attachment-lightbox__img" src={displayUrl} alt="" />}
        {withheldForMotion && (
          <button
            type="button"
            className="attachment-lightbox__play"
            onClick={() => setUserPlayedGif(true)}
          >
            Reproduzir animação
          </button>
        )}
      </div>
    </AttachmentViewerShell>
  );
}
