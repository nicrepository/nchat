import type { ChannelAttachment } from "./chatTypes";

/**
 * Authoritative preview capability levels for the unified attachment viewer
 * taxonomy (issue #1196).
 */
export type PreviewCapability = "FULL_PREVIEW" | "METADATA_PREVIEW" | "NO_PREVIEW";

const VALID_CAPABILITIES = new Set<PreviewCapability>([
  "FULL_PREVIEW",
  "METADATA_PREVIEW",
  "NO_PREVIEW",
]);

const FULL_PREVIEW_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "application/pdf",
  "text/csv",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.oasis.opendocument.text",
  "application/rtf",
  "application/vnd.oasis.opendocument.spreadsheet",
]);

const METADATA_PREVIEW_MIMES = new Set([
  "image/webp",
  "text/plain",
  "text/markdown",
  "text/tab-separated-values",
  "application/json",
  "application/xml",
  "application/zip",
  "message/rfc822",
  "application/vnd.oasis.opendocument.presentation",
  "audio/mpeg",
  "application/ogg",
  "audio/wave",
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/x-msvideo",
]);

function isPreviewCapability(value: unknown): value is PreviewCapability {
  return typeof value === "string" && VALID_CAPABILITIES.has(value as PreviewCapability);
}

/**
 * Narrows an unknown server-provided value to a known PreviewCapability.
 * Missing or unrecognized values fail closed to `"NO_PREVIEW"`.
 */
export function parsePreviewCapability(value: unknown): PreviewCapability {
  return isPreviewCapability(value) ? value : "NO_PREVIEW";
}

function normalizeMime(contentType: string): string {
  return contentType.split(";")[0].trim().toLowerCase();
}

/**
 * Resolves an attachment's preview capability, trusting the server-supplied
 * `previewCapability` when valid and otherwise falling back strictly on the
 * server-detected `contentType` and `previewStatus` — never on `filename` or
 * file extension.
 */
export function resolvePreviewCapability(
  attachment: Pick<ChannelAttachment, "contentType" | "previewStatus"> & {
    previewCapability?: unknown;
  },
): PreviewCapability {
  if (isPreviewCapability(attachment.previewCapability)) {
    return attachment.previewCapability;
  }
  const mime = normalizeMime(attachment.contentType);
  if (FULL_PREVIEW_MIMES.has(mime)) {
    return attachment.previewStatus === "unsupported" || attachment.previewStatus === "blocked"
      ? "METADATA_PREVIEW"
      : "FULL_PREVIEW";
  }
  if (METADATA_PREVIEW_MIMES.has(mime)) {
    return "METADATA_PREVIEW";
  }
  return "NO_PREVIEW";
}
