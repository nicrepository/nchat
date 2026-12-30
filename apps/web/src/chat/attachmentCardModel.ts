/**
 * Pure presentation model for format-aware inline attachment cards on the
 * message timeline (issue #1201, epic #806).
 *
 * Reuses the existing scan, preview, document, image, audio, video, and
 * capability rules without issuing network requests or altering authorization
 * gates. Every decision here controls only what the card displays or offers;
 * file-service remains authoritative on every fetch.
 */

import { isVoiceMessage } from "./attachmentAudioRules";
import {
  canOpenDocumentPreview,
  documentPreviewKind,
  readsAsText,
} from "./attachmentDocumentRules";
import {
  canShowOriginalForFailedPreview,
  canShowOriginalInline,
  isImageAttachment,
  withinInlineOriginalCap,
} from "./attachmentImageRules";
import { normalizeAttachmentMime } from "./attachmentKinds";
import { resolvePreviewCapability } from "./attachmentPreviewCapability";
import { isVideoAttachment } from "./attachmentVideoRules";
import { formatAttachmentTypeLabel } from "./attachmentViewerMeta";
import { isPreviewAvailable, isPreviewPending, type ChannelAttachment } from "./chatTypes";

export type AttachmentCardFamily =
  | "voice"
  | "image"
  | "document"
  | "spreadsheet"
  | "text"
  | "video"
  | "audio"
  | "file";

export type AttachmentFormatTone =
  | "pdf"
  | "document"
  | "presentation"
  | "spreadsheet"
  | "text"
  | "archive"
  | "media"
  | "default";

export interface AttachmentPreviewNotice {
  kind: "preparing" | "unavailable";
  text: string;
}

const TEXT_FAMILY_MIMES = new Set([
  "text/markdown",
  "text/tab-separated-values",
  "application/json",
  "application/xml",
]);

const TONE_MATCHERS: ReadonlyArray<readonly [(mime: string) => boolean, AttachmentFormatTone]> = [
  [(mime) => mime === "application/pdf", "pdf"],
  [
    (mime) =>
      mime === "text/csv" ||
      mime === "text/tab-separated-values" ||
      mime.includes("spreadsheet") ||
      mime.includes("excel"),
    "spreadsheet",
  ],
  [(mime) => mime.includes("presentation") || mime.includes("powerpoint"), "presentation"],
  [
    (mime) =>
      mime.includes("wordprocessing") ||
      mime.includes("opendocument.text") ||
      mime === "application/rtf",
    "document",
  ],
  [(mime) => mime === "application/zip", "archive"],
  [
    (mime) => mime.startsWith("image/") || mime.startsWith("video/") || mime.startsWith("audio/"),
    "media",
  ],
  [
    (mime) => mime.startsWith("text/") || mime === "application/json" || mime === "application/xml",
    "text",
  ],
];

function isAudioMime(mime: string): boolean {
  return mime.startsWith("audio/") || mime === "application/ogg";
}

function resolveDocumentOrTextFamily(
  attachment: ChannelAttachment,
  mime: string,
): AttachmentCardFamily | null {
  const kind = documentPreviewKind(attachment);
  if (kind === "pages") return "document";
  if (kind === "sheets") {
    // Legacy delimited text was stored as text/plain with a ready sheet preview.
    if (mime === "text/plain" && !isPreviewAvailable(attachment.previewStatus)) {
      return "text";
    }
    return "spreadsheet";
  }
  if (TEXT_FAMILY_MIMES.has(mime)) return "text";
  // A ready legacy ZIP container is resolved by its server manifest in DocumentPreviewViewer.
  if (mime === "application/zip" && isPreviewAvailable(attachment.previewStatus)) {
    return "document";
  }
  return null;
}

/** Classifies an attachment into the timeline card family that renders it. */
export function resolveAttachmentCardFamily(attachment: ChannelAttachment): AttachmentCardFamily {
  if (isVoiceMessage(attachment)) return "voice";
  if (isImageAttachment(attachment)) return "image";
  if (isVideoAttachment(attachment)) return "video";
  const mime = normalizeAttachmentMime(attachment.contentType);
  if (isAudioMime(mime)) return "audio";
  return resolveDocumentOrTextFamily(attachment, mime) ?? "file";
}

/** Returns the subtle visual accent tone for a card's format icon badge. */
export function resolveAttachmentFormatTone(attachment: ChannelAttachment): AttachmentFormatTone {
  const mime = normalizeAttachmentMime(attachment.contentType);
  for (const [matches, tone] of TONE_MATCHERS) {
    if (matches(mime)) return tone;
  }
  return "default";
}

/** Short human-readable format label (PDF, PNG, XLSX, JSON, etc.). */
export function resolveAttachmentFormatBadge(attachment: ChannelAttachment): string {
  return formatAttachmentTypeLabel(attachment.filename, attachment.contentType);
}

/**
 * Clean WebP images have no server-derived inline preview, so the timeline
 * fetches zero bytes while still offering on-demand viewing inside the unified
 * AttachmentViewerShell (subject to the standard inline size cap).
 */
export function canOpenImageInViewerWithoutInlinePreview(attachment: ChannelAttachment): boolean {
  return (
    attachment.status === "clean" &&
    normalizeAttachmentMime(attachment.contentType) === "image/webp" &&
    withinInlineOriginalCap(attachment)
  );
}

/** Only images the message itself can open, including cards hidden behind +N. */
export function canNavigateImage(attachment: ChannelAttachment): boolean {
  if (!isImageAttachment(attachment) || attachment.status !== "clean") return false;
  return (
    isPreviewAvailable(attachment.previewStatus) ||
    canShowOriginalInline(attachment) ||
    canShowOriginalForFailedPreview(attachment)
  );
}

/**
 * Reports whether a clean attachment without a full inline renderer should
 * offer a "Detalhes" action that opens the safe metadata/download fallback
 * inside the unified AttachmentViewerShell.
 */
export function canOpenFallbackInViewer(
  attachment: ChannelAttachment,
  family: AttachmentCardFamily,
): boolean {
  if (attachment.status !== "clean" || canOpenDocumentPreview(attachment)) return false;
  if (family === "text" || family === "file") return true;
  if (family !== "document" && family !== "spreadsheet") return false;
  return (
    attachment.previewStatus === "blocked" &&
    resolvePreviewCapability(attachment) !== "FULL_PREVIEW"
  );
}

const MEDIA_WITHOUT_PREVIEW_NOTICE = new Set<AttachmentCardFamily>(["voice", "video", "audio"]);
const FALLBACK_NOTICE_FAMILIES = new Set<AttachmentCardFamily>(["text", "file"]);

function isPendingOrExpired(previewStatus: ChannelAttachment["previewStatus"]): boolean {
  return isPreviewPending(previewStatus) || previewStatus === "expired";
}

function resolveImagePreviewNotice(attachment: ChannelAttachment): AttachmentPreviewNotice | null {
  const isWebP = normalizeAttachmentMime(attachment.contentType) === "image/webp";
  if (!isWebP && isPreviewPending(attachment.previewStatus)) {
    return { kind: "preparing", text: "Preparando visualização…" };
  }
  return null;
}

function resolveDocumentPreviewNotice(
  attachment: ChannelAttachment,
  family: "document" | "spreadsheet",
): AttachmentPreviewNotice | null {
  if (isPendingOrExpired(attachment.previewStatus)) {
    return { kind: "preparing", text: "Preparando visualização…" };
  }
  if (family === "spreadsheet" && attachment.previewStatus === "blocked") {
    return { kind: "unavailable", text: "Pré-visualização indisponível." };
  }
  return null;
}

/**
 * Derives a compact, non-alarmist preview status notice for the card metadata
 * row. Scan states are omitted because the card already renders them explicitly.
 */
export function resolveAttachmentPreviewNotice(
  attachment: ChannelAttachment,
  family: AttachmentCardFamily,
): AttachmentPreviewNotice | null {
  if (attachment.status !== "clean" || MEDIA_WITHOUT_PREVIEW_NOTICE.has(family)) return null;
  if (readsAsText(attachment)) return null;
  if (family === "image") return resolveImagePreviewNotice(attachment);
  if (family === "document" || family === "spreadsheet") {
    return resolveDocumentPreviewNotice(attachment, family);
  }
  if (
    FALLBACK_NOTICE_FAMILIES.has(family) &&
    resolvePreviewCapability(attachment) !== "FULL_PREVIEW"
  ) {
    return { kind: "unavailable", text: "Sem pré-visualização inline" };
  }
  return null;
}
