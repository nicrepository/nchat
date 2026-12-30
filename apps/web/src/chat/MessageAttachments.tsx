/**
 * Attachments rendered inside a message (RF-32).
 *
 * The three scan states are the whole component, and each one is drawn from the
 * *server's* status rather than from anything this file decides:
 *
 *   pending_scan  the file exists and has not been ruled on. Name and size, no
 *                 preview, no player, no download — an unapproved file is not
 *                 offered, and the request would be refused anyway;
 *   clean         the approved case. Thumbnail, inline video and download, all
 *                 through the same authenticated components the details panel
 *                 uses, so the eligibility rules are written once;
 *   rejected      blocked. Said plainly, with no action at all.
 *
 * Nothing here is a control. AttachmentThumbnail, AttachmentVideo and the
 * download below all fetch through the authenticated client, and file-service
 * re-checks visibility and scan state on every request. This component decides
 * what to *offer*, never what may be obtained.
 *
 * No URL is ever built from a filename, and no address outlives the click that
 * created it: the download's object URL is revoked in the same task.
 *
 * Images and GIFs (issue #491) are the one exception to "a row per
 * attachment": AttachmentImagePreview draws a large preview above the same
 * name/size/status/Baixar footer every other type shows in its row, and a
 * click on it asks AttachmentViewerHost to open AttachmentLightbox. The viewer
 * is hosted above the timeline rather than here (issue #675) so it survives the
 * virtualization unmounting this message underneath it; this component only
 * ever asks, and the host owns the one viewer that can be open at a time and
 * the focus return that goes with it.
 *
 * Each attachment is also its own lazy-hydration unit (issue #675): far from
 * the viewport it is a shell with no request behind it, and the gate it
 * provides is what every renderer below reads before fetching anything.
 */

import { useState, type Ref } from "react";

import AttachmentAudio from "./AttachmentAudio";
import AttachmentDocumentPreview from "./AttachmentDocumentPreview";
import AttachmentImagePreview, { type AttachmentImageOpenPayload } from "./AttachmentImagePreview";
import AttachmentThumbnail from "./AttachmentThumbnail";
import AttachmentVideo from "./AttachmentVideo";
import AttachmentViewerHost from "./AttachmentViewerHost";
import {
  canNavigateImage,
  canOpenFallbackInViewer,
  canOpenImageInViewerWithoutInlinePreview,
  resolveAttachmentCardFamily,
  resolveAttachmentFormatBadge,
  resolveAttachmentFormatTone,
  resolveAttachmentPreviewNotice,
  type AttachmentCardFamily,
} from "./attachmentCardModel";
import { fileIconFor } from "./attachmentKinds";
import { useAttachmentViewer } from "./attachmentViewer";
import type { AttachmentViewerContextMeta } from "./attachmentViewerMeta";
import { AttachmentHydrationContext, useLazyAttachment } from "./lazyAttachment";
import { isImageAttachment } from "./attachmentImageRules";
import { canOpenDocumentPreview } from "./attachmentDocumentRules";
import { saveAttachmentToDisk, useAttachmentDownload } from "./attachmentDownload";
import { formatFileSize } from "./conversationDetailsDisplay";
import { type ChannelAttachment } from "./chatTypes";

/**
 * Downloads one approved attachment.
 *
 * The bytes come through the authenticated client, exactly like the preview and
 * the video, because the content route needs an Authorization header that an
 * anchor cannot send. The object URL exists only long enough for the browser to
 * take the blob, and is revoked immediately after: nothing here produces an
 * address that can be shared, bookmarked or replayed.
 *
 * Rendered only for a clean attachment. A failure says so and changes nothing
 * else — the row keeps its name, size and status.
 */
function AttachmentDownloadButton({ attachment }: { attachment: ChannelAttachment }) {
  const { state, download } = useAttachmentDownload(attachment);

  return (
    <>
      <button
        type="button"
        className="chat-msg-area__attachment-action"
        aria-label={`Baixar ${attachment.filename}`}
        disabled={state === "loading"}
        data-testid={`chat-message-attachment-download-${attachment.id}`}
        onClick={() => void download()}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          download
        </span>
        {state === "loading" ? "Baixando…" : "Baixar"}
      </button>
      {state === "failed" && (
        <span
          className="chat-msg-area__attachment-note chat-msg-area__attachment-note--error"
          role="alert"
        >
          Não foi possível baixar o arquivo.
        </span>
      )}
    </>
  );
}

interface MessageAttachmentProps {
  attachment: ChannelAttachment;
  onOpenImage: (attachment: ChannelAttachment, payload: AttachmentImageOpenPayload) => void;
  onOpenDocument: (attachment: ChannelAttachment, trigger: HTMLButtonElement) => void;
  onOpenFallback: (attachment: ChannelAttachment, trigger: HTMLButtonElement) => void;
}

interface AttachmentBodyProps extends MessageAttachmentProps {
  /** The lazy-hydration observer's target — see MessageAttachment below. */
  rowRef: Ref<HTMLLIElement>;
}

/**
 * A voice message's compact presentation (issue #670): a player and its scan
 * status, and deliberately nothing else — no filename, so a recording never
 * shows as "recording-1699999999.webm" the way an ordinary attachment shows
 * its name. AttachmentAudio already draws nothing for a rejected recording
 * and a note for one still being scanned, so the status line below only adds
 * the words those two silent states are missing; a clean, playable one needs
 * no second confirmation once the player itself is on screen.
 *
 * The one action it offers is the download (issue #740), drawn inside the
 * player between the time and the speed. It goes through the same
 * authenticated content route every other attachment's Baixar uses — a voice
 * message is an ordinary attachment as far as file-service is concerned, so
 * the conversation check and the malware-scan gate that decide it are the
 * existing ones, unchanged and re-evaluated on the request the click makes.
 */
function VoiceMessageAttachment({
  attachment,
  rowRef,
}: {
  attachment: ChannelAttachment;
  rowRef: Ref<HTMLLIElement>;
}) {
  // Built from ids and metadata the message already carries, so constructing
  // it costs no request: a timeline of recordings still fetches nothing until
  // someone presses a button.
  const download = {
    label: "Baixar mensagem de voz",
    title: "Baixar áudio",
    start: () => saveAttachmentToDisk(attachment),
  };

  return (
    <li
      ref={rowRef}
      className="chat-msg-area__attachment chat-msg-area__attachment--voice"
      data-testid={`chat-message-attachment-${attachment.id}`}
    >
      <span className="chat-msg-area__attachment-icon" aria-hidden="true">
        <span className="material-symbols-outlined">mic</span>
      </span>
      <div className="chat-msg-area__voice-body">
        <AttachmentAudio attachment={attachment} download={download} />
        {attachment.status !== "clean" && (
          <span
            className={`chat-msg-area__attachment-status chat-msg-area__attachment-status--${attachment.status}`}
            data-testid={`chat-message-attachment-status-${attachment.id}`}
          >
            {attachment.status === "pending_scan" && "Verificando mensagem de voz…"}
            {attachment.status === "rejected" && "Bloqueado pela verificação de segurança"}
          </span>
        )}
      </div>
    </li>
  );
}

/**
 * One attachment, and the lazy-hydration gate that decides when it may fetch
 * anything (issue #675).
 *
 * The gate is provided here rather than passed down: every renderer below —
 * image preview, document card, thumbnail, video poster — reads it from context
 * through its own hook, so a new attachment type inherits the policy without
 * threading a prop through it.
 */
function MessageAttachment(props: MessageAttachmentProps) {
  const { ref, gate } = useLazyAttachment();
  return (
    <AttachmentHydrationContext.Provider value={gate}>
      <AttachmentBody {...props} rowRef={ref} />
    </AttachmentHydrationContext.Provider>
  );
}

function AttachmentFileIcon({ attachment }: { attachment: ChannelAttachment }) {
  const tone = resolveAttachmentFormatTone(attachment);
  return (
    <span
      className={`chat-msg-area__attachment-icon chat-msg-area__attachment-icon--${tone}`}
      aria-hidden="true"
    >
      <span className="material-symbols-outlined">{fileIconFor(attachment.contentType)}</span>
    </span>
  );
}

function AttachmentMeta({
  attachment,
  family,
}: {
  attachment: ChannelAttachment;
  family: AttachmentCardFamily;
}) {
  const formatBadge = resolveAttachmentFormatBadge(attachment);
  const notice = resolveAttachmentPreviewNotice(attachment, family);
  return (
    <span className="chat-msg-area__attachment-text">
      {/* A filename is text. It is never a URL and never markup. */}
      <span className="chat-msg-area__attachment-name">{attachment.filename}</span>
      <span className="chat-msg-area__attachment-meta">
        <span className="chat-msg-area__attachment-format">{formatBadge}</span>
        {formatFileSize(attachment.size)}
        <span
          className={`chat-msg-area__attachment-status chat-msg-area__attachment-status--${attachment.status}`}
          data-testid={`chat-message-attachment-status-${attachment.id}`}
        >
          {attachment.status === "pending_scan" && "Verificando arquivo…"}
          {attachment.status === "clean" && "Verificado"}
          {attachment.status === "rejected" && "Bloqueado pela verificação de segurança"}
        </span>
      </span>
      {notice && (
        <span
          className={`chat-msg-area__attachment-preview-note chat-msg-area__attachment-preview-note--${notice.kind}`}
          role={notice.kind === "preparing" ? "status" : undefined}
        >
          {notice.text}
        </span>
      )}
    </span>
  );
}

function AttachmentDetailsButton({
  attachment,
  onOpen,
}: {
  attachment: ChannelAttachment;
  onOpen: (attachment: ChannelAttachment, trigger: HTMLButtonElement) => void;
}) {
  return (
    <button
      type="button"
      className="chat-msg-area__attachment-action"
      aria-label={`Detalhes de ${attachment.filename}`}
      onClick={(event) => onOpen(attachment, event.currentTarget)}
    >
      <span className="material-symbols-outlined" aria-hidden="true">
        info
      </span>
      Detalhes
    </button>
  );
}

/** Offered only when some viewer can read the file. */
function AttachmentOpenButton({
  attachment,
  onOpen,
}: {
  attachment: ChannelAttachment;
  onOpen: (attachment: ChannelAttachment, trigger: HTMLButtonElement) => void;
}) {
  if (!canOpenDocumentPreview(attachment)) return null;
  return (
    <button
      type="button"
      className="chat-msg-area__attachment-action"
      aria-label={`Visualizar ${attachment.filename}`}
      onClick={(event) => onOpen(attachment, event.currentTarget)}
    >
      <span className="material-symbols-outlined" aria-hidden="true">
        visibility
      </span>
      Visualizar
    </button>
  );
}

function ImageAttachmentCard({
  attachment,
  rowRef,
  onOpenImage,
}: {
  attachment: ChannelAttachment;
  rowRef: Ref<HTMLLIElement>;
  onOpenImage: (attachment: ChannelAttachment, payload: AttachmentImageOpenPayload) => void;
}) {
  const canOpenOnDemand = canOpenImageInViewerWithoutInlinePreview(attachment);
  return (
    <li
      ref={rowRef}
      className="chat-msg-area__attachment chat-msg-area__attachment--image"
      data-testid={`chat-message-attachment-${attachment.id}`}
    >
      <AttachmentImagePreview
        attachment={attachment}
        fallback={<AttachmentFileIcon attachment={attachment} />}
        onOpen={(payload) => onOpenImage(attachment, payload)}
      />
      <div className="chat-msg-area__attachment-row">
        <AttachmentMeta attachment={attachment} family="image" />
        {canOpenOnDemand && (
          <button
            type="button"
            className="chat-msg-area__attachment-action"
            aria-label={`Visualizar ${attachment.filename}`}
            onClick={(event) =>
              onOpenImage(attachment, {
                trigger: event.currentTarget,
                blob: null,
                isOriginal: false,
              })
            }
          >
            <span className="material-symbols-outlined" aria-hidden="true">
              visibility
            </span>
            Visualizar
          </button>
        )}
        {attachment.status === "clean" && <AttachmentDownloadButton attachment={attachment} />}
      </div>
    </li>
  );
}

function DocumentAttachmentCard({
  attachment,
  family,
  rowRef,
  onOpenDocument,
  onOpenFallback,
}: {
  attachment: ChannelAttachment;
  family: "document" | "spreadsheet";
  rowRef: Ref<HTMLLIElement>;
  onOpenDocument: (attachment: ChannelAttachment, trigger: HTMLButtonElement) => void;
  onOpenFallback: (attachment: ChannelAttachment, trigger: HTMLButtonElement) => void;
}) {
  const isClean = attachment.status === "clean";
  return (
    <li
      ref={rowRef}
      className={`chat-msg-area__attachment chat-msg-area__attachment--${family}`}
      data-testid={`chat-message-attachment-${attachment.id}`}
    >
      {isClean && (
        <AttachmentDocumentPreview
          attachment={attachment}
          onOpen={(trigger) => onOpenDocument(attachment, trigger)}
        />
      )}
      <div className="chat-msg-area__attachment-row">
        <AttachmentFileIcon attachment={attachment} />
        <AttachmentMeta attachment={attachment} family={family} />
      </div>
      {isClean && (
        <div className="chat-msg-area__attachment-actions">
          <AttachmentOpenButton attachment={attachment} onOpen={onOpenDocument} />
          {canOpenFallbackInViewer(attachment, family) && (
            <AttachmentDetailsButton attachment={attachment} onOpen={onOpenFallback} />
          )}
          <AttachmentDownloadButton attachment={attachment} />
        </div>
      )}
    </li>
  );
}

function GenericAttachmentCard({
  attachment,
  family,
  rowRef,
  onOpenDocument,
  onOpenFallback,
}: {
  attachment: ChannelAttachment;
  family: "video" | "audio" | "text" | "file";
  rowRef: Ref<HTMLLIElement>;
  onOpenDocument: (attachment: ChannelAttachment, trigger: HTMLButtonElement) => void;
  onOpenFallback: (attachment: ChannelAttachment, trigger: HTMLButtonElement) => void;
}) {
  const showDetails = canOpenFallbackInViewer(attachment, family);
  const showDownload = attachment.status === "clean";
  return (
    <li
      ref={rowRef}
      className={`chat-msg-area__attachment chat-msg-area__attachment--${family}`}
      data-testid={`chat-message-attachment-${attachment.id}`}
    >
      <div className="chat-msg-area__attachment-row">
        <AttachmentThumbnail
          attachment={attachment}
          fallback={<AttachmentFileIcon attachment={attachment} />}
        />
        <AttachmentMeta attachment={attachment} family={family} />
        <AttachmentOpenButton attachment={attachment} onOpen={onOpenDocument} />
        {showDetails && <AttachmentDetailsButton attachment={attachment} onOpen={onOpenFallback} />}
        {showDownload && <AttachmentDownloadButton attachment={attachment} />}
      </div>
      <AttachmentVideo attachment={attachment} />
      <AttachmentAudio attachment={attachment} />
    </li>
  );
}

function AttachmentBody({
  attachment,
  onOpenImage,
  onOpenDocument,
  onOpenFallback,
  rowRef,
}: AttachmentBodyProps) {
  const family = resolveAttachmentCardFamily(attachment);
  if (family === "voice") {
    return <VoiceMessageAttachment attachment={attachment} rowRef={rowRef} />;
  }
  if (family === "image") {
    return (
      <ImageAttachmentCard attachment={attachment} rowRef={rowRef} onOpenImage={onOpenImage} />
    );
  }
  if (family === "document" || family === "spreadsheet") {
    return (
      <DocumentAttachmentCard
        attachment={attachment}
        family={family}
        rowRef={rowRef}
        onOpenDocument={onOpenDocument}
        onOpenFallback={onOpenFallback}
      />
    );
  }
  return (
    <GenericAttachmentCard
      attachment={attachment}
      family={family}
      rowRef={rowRef}
      onOpenDocument={onOpenDocument}
      onOpenFallback={onOpenFallback}
    />
  );
}

export default function MessageAttachments(props: {
  attachments: ChannelAttachment[] | undefined;
  viewerContext?: AttachmentViewerContextMeta;
}) {
  // The host steps aside when the timeline already provides one above the list,
  // which is what keeps an open viewer alive after virtualization unmounts this
  // message (issue #675). Rendered on its own, this is still self-sufficient.
  return (
    <AttachmentViewerHost>
      <MessageAttachmentList {...props} />
    </AttachmentViewerHost>
  );
}

function MessageAttachmentList({
  attachments,
  viewerContext,
}: {
  attachments: ChannelAttachment[] | undefined;
  viewerContext?: AttachmentViewerContextMeta;
}) {
  const viewer = useAttachmentViewer();
  const [expandedRuns, setExpandedRuns] = useState<Set<number>>(() => new Set());

  if (!attachments || attachments.length === 0) return null;

  const segments: Array<
    | { kind: "images"; attachments: ChannelAttachment[] }
    | { kind: "file"; attachment: ChannelAttachment }
  > = [];
  for (const attachment of attachments) {
    if (isImageAttachment(attachment)) {
      const last = segments.at(-1);
      if (last?.kind === "images") last.attachments.push(attachment);
      else segments.push({ kind: "images", attachments: [attachment] });
    } else {
      segments.push({ kind: "file", attachment });
    }
  }

  const openImage = (openedAttachment: ChannelAttachment, payload: AttachmentImageOpenPayload) =>
    viewer.openImage(
      openedAttachment,
      payload,
      viewerContext,
      attachments.filter(canNavigateImage),
    );
  const openDocument = (openedAttachment: ChannelAttachment, trigger: HTMLButtonElement) =>
    viewer.openDocument(openedAttachment, trigger, viewerContext);
  const openFallback = (openedAttachment: ChannelAttachment, trigger: HTMLButtonElement) =>
    viewer.openFallback(openedAttachment, trigger, viewerContext);

  return (
    <>
      <ul className="chat-msg-area__attachments" aria-label="Anexos da mensagem">
        {segments.map((segment, index) => {
          if (segment.kind === "file") {
            return (
              <MessageAttachment
                key={segment.attachment.id}
                attachment={segment.attachment}
                onOpenImage={openImage}
                onOpenDocument={openDocument}
                onOpenFallback={openFallback}
              />
            );
          }
          const expanded = expandedRuns.has(index);
          const visible = expanded ? segment.attachments : segment.attachments.slice(0, 4);
          const hidden = segment.attachments.length - visible.length;
          return (
            <li key={`images-${segment.attachments[0].id}`} className="chat-msg-area__image-run">
              <ul
                className={`chat-msg-area__image-grid chat-msg-area__image-grid--${Math.min(segment.attachments.length, 4)}`}
                data-testid="chat-message-image-grid"
                data-count={segment.attachments.length}
                aria-label={`${segment.attachments.length} imagens anexadas`}
              >
                {visible.map((attachment) => (
                  <MessageAttachment
                    key={attachment.id}
                    attachment={attachment}
                    onOpenImage={openImage}
                    onOpenDocument={openDocument}
                    onOpenFallback={openFallback}
                  />
                ))}
              </ul>
              {hidden > 0 && (
                <button
                  type="button"
                  className="chat-msg-area__image-grid-more"
                  aria-label={`Mostrar mais ${hidden} ${hidden === 1 ? "imagem" : "imagens"}`}
                  onClick={() =>
                    setExpandedRuns((current) => {
                      const next = new Set(current);
                      next.add(index);
                      return next;
                    })
                  }
                >
                  +{hidden}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}
