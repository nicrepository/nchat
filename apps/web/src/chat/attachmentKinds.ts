/**
 * Attachment presentation helpers shared across the timeline, viewer header,
 * and global search (issues #900, #1200, #1201).
 *
 * Document viewer eligibility is owned by attachmentDocumentRules.ts so the
 * search, message timeline and recent-files surfaces share the same rule.
 */

const ICON_MATCHERS: ReadonlyArray<readonly [(mime: string) => boolean, string]> = [
  [(mime) => mime.startsWith("image/"), "image"],
  [(mime) => mime.startsWith("video/"), "movie"],
  [(mime) => mime.startsWith("audio/") || mime === "application/ogg", "graphic_eq"],
  [(mime) => mime === "application/pdf", "picture_as_pdf"],
  [
    (mime) =>
      mime === "text/csv" ||
      mime === "text/tab-separated-values" ||
      mime.includes("spreadsheet") ||
      mime.includes("excel"),
    "table_chart",
  ],
  [(mime) => mime.includes("presentation") || mime.includes("powerpoint"), "slideshow"],
  [(mime) => mime === "application/zip", "folder_zip"],
  [
    (mime) =>
      mime.startsWith("text/") ||
      mime.includes("wordprocessing") ||
      mime.includes("opendocument.text") ||
      mime === "application/rtf" ||
      mime === "application/json" ||
      mime === "application/xml",
    "description",
  ],
];

/** Normalizes a MIME header value to its lowercase essence without parameters. */
export function normalizeAttachmentMime(contentType: string): string {
  return contentType.split(";")[0].trim().toLowerCase();
}

/** Shared MIME-to-Material-Symbol mapping used by timeline, viewer, and search. */
export function fileIconFor(contentType: string): string {
  const mime = normalizeAttachmentMime(contentType);
  for (const [matches, icon] of ICON_MATCHERS) {
    if (matches(mime)) return icon;
  }
  return "draft";
}
