/**
 * AttachmentLightbox — enlarged image/GIF viewer hosted inside the unified
 * AttachmentViewerShell using ImageRenderer for fit-to-screen presentation
 * (issues #491, #1199, #1202).
 */

import { useEffect, useMemo, useState } from "react";

import "./AttachmentLightbox.css";
import AttachmentViewerShell, { AttachmentViewerContent } from "./AttachmentViewerShell";
import ImageRenderer from "./ImageRenderer";
import { isGifAttachment } from "./attachmentImageRules";
import type { AttachmentViewerContextMeta } from "./attachmentViewerMeta";
import { useAttachmentBlobUrl } from "./useAttachmentBlobUrl";
import { usePrefersReducedMotion } from "./useReducedMotion";
import { fetchAttachmentContent, fetchAttachmentPreview } from "./filesApi";
import type { ChannelAttachment } from "./chatTypes";

interface AttachmentLightboxProps {
  attachment: ChannelAttachment;
  messageImages?: readonly ChannelAttachment[];
  inlineBlob: Blob | null;
  inlineIsOriginal: boolean;
  context?: AttachmentViewerContextMeta;
  onClose: () => void;
}

export default function AttachmentLightbox({
  attachment: initial,
  messageImages = [],
  inlineBlob,
  inlineIsOriginal,
  context,
  onClose,
}: AttachmentLightboxProps) {
  const [selected, setSelected] = useState<ChannelAttachment | null>(null);
  const attachment = selected ?? initial;
  const index = messageImages.findIndex((image) => image.id === attachment.id);
  const navigable = index >= 0 && messageImages.length > 1;

  function navigate(step: -1 | 1) {
    const next = messageImages[index + step];
    if (next) setSelected(next);
  }

  return (
    <AttachmentViewerShell
      titleId={`attachment-lightbox-title-${attachment.id}`}
      title={attachment.filename}
      closeLabel="Fechar visualização ampliada"
      attachment={attachment}
      context={context}
      onClose={onClose}
      onNavigate={navigable ? navigate : undefined}
    >
      {navigable && (
        <div
          className="attachment-lightbox__navigation"
          role="group"
          aria-label="Imagens da mensagem"
        >
          <button
            type="button"
            aria-label="Imagem anterior"
            title="Imagem anterior (←)"
            aria-keyshortcuts="ArrowLeft"
            disabled={index === 0}
            onClick={() => navigate(-1)}
          >
            <span className="material-symbols-outlined" aria-hidden="true">
              chevron_left
            </span>
          </button>
          <span role="status" aria-atomic="true">
            {index + 1} de {messageImages.length}
          </span>
          <button
            type="button"
            aria-label="Próxima imagem"
            title="Próxima imagem (→)"
            aria-keyshortcuts="ArrowRight"
            disabled={index === messageImages.length - 1}
            onClick={() => navigate(1)}
          >
            <span className="material-symbols-outlined" aria-hidden="true">
              chevron_right
            </span>
          </button>
        </div>
      )}
      <LightboxImage
        key={attachment.id}
        attachment={attachment}
        inlineBlob={selected ? null : inlineBlob}
        inlineIsOriginal={!selected && inlineIsOriginal}
        onSwipe={navigable ? navigate : undefined}
      />
    </AttachmentViewerShell>
  );
}

function LightboxImage({
  attachment,
  inlineBlob,
  inlineIsOriginal,
  onSwipe,
}: Pick<AttachmentLightboxProps, "attachment" | "inlineBlob" | "inlineIsOriginal"> & {
  onSwipe?: (step: -1 | 1) => void;
}) {
  const [userPlayedGif, setUserPlayedGif] = useState(false);
  const gif = isGifAttachment(attachment);
  const reducedMotion = usePrefersReducedMotion();
  const withheldForMotion = gif && reducedMotion && !inlineIsOriginal && !userPlayedGif;
  const { url, loading, onDecodeError } = useLightboxSource(
    attachment.id,
    inlineBlob,
    inlineIsOriginal,
    withheldForMotion,
  );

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
    <AttachmentViewerContent
      loading={loading}
      loadingLabel="Carregando imagem…"
      error={url ? null : "Não foi possível carregar a imagem."}
    >
      {url && (
        <ImageRenderer
          src={url}
          alt={attachment.filename || "Imagem"}
          resetKey={attachment.id}
          overlay={playButton}
          onDecodeError={onDecodeError}
          onSwipe={onSwipe}
        />
      )}
    </AttachmentViewerContent>
  );
}

function useLightboxSource(
  id: string,
  inlineBlob: Blob | null,
  inlineIsOriginal: boolean,
  staticFrame: boolean,
) {
  const [failedInlineUrl, setFailedInlineUrl] = useState<string | null>(null);

  const inlineUrl = useMemo(
    () => (inlineBlob ? URL.createObjectURL(inlineBlob) : null),
    [inlineBlob],
  );
  useEffect(() => {
    if (!inlineUrl) return;
    return () => URL.revokeObjectURL(inlineUrl);
  }, [inlineUrl]);

  // Navigation starts without inline bytes. For reduced motion fetch only the static frame.
  const fetchEnabled = !inlineIsOriginal && !(staticFrame && inlineBlob);
  const fetched = useAttachmentBlobUrl(
    id,
    fetchEnabled,
    staticFrame ? fetchAttachmentPreview : fetchAttachmentContent,
  );
  const fallback = failedInlineUrl === inlineUrl ? null : inlineUrl;
  const url = fetched.url ?? fallback;
  return {
    url,
    loading: !url && fetchEnabled && !fetched.failed,
    onDecodeError: fetched.url ? fetched.onLoadError : () => setFailedInlineUrl(inlineUrl),
  };
}
