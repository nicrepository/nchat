/**
 * Versioned v1 schema and fail-closed parser for the unified attachment preview
 * manifest (issue #1197).
 *
 * Previews are always fetched via authenticated file-service endpoints; this
 * contract deliberately excludes public or pre-signed URLs and storage keys.
 */

export const PREVIEW_MANIFEST_SCHEMA_VERSION = 1 as const;

export type PreviewLifecycleState =
  | "pending"
  | "scanning"
  | "generating"
  | "available"
  | "failed"
  | "blocked"
  | "expired";

export type PreviewKind = "image" | "document" | "spreadsheet" | "text" | "none";

export type PreviewVariant = "thumbnail" | "timeline" | "viewer";

export interface PreviewManifestPage {
  number: number;
  width?: number;
  height?: number;
}

export interface PreviewManifestSheet {
  id: string;
  name: string;
}

export interface PreviewManifest {
  schema_version: typeof PREVIEW_MANIFEST_SCHEMA_VERSION;
  attachment_id: string;
  preview_status: PreviewLifecycleState;
  preview_kind: PreviewKind;
  mime_type: string;
  file_name: string;
  size: number;
  page_count?: number;
  pages?: PreviewManifestPage[];
  width?: number;
  height?: number;
  variants?: PreviewVariant[];
  sheets?: PreviewManifestSheet[];
}

const VALID_STATUSES = new Set<PreviewLifecycleState>([
  "pending",
  "scanning",
  "generating",
  "available",
  "failed",
  "blocked",
  "expired",
]);

const VALID_KINDS = new Set<PreviewKind>(["image", "document", "spreadsheet", "text", "none"]);
const VALID_VARIANTS = new Set<PreviewVariant>(["thumbnail", "timeline", "viewer"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function hasUrlScheme(value: string): boolean {
  const lower = value.trim().toLowerCase();
  return lower.includes("://") || lower.startsWith("javascript:") || lower.startsWith("data:");
}

function parseDimensions(
  rawWidth: unknown,
  rawHeight: unknown,
): { width?: number; height?: number } | null {
  if (rawWidth === undefined && rawHeight === undefined) return {};
  if (!isPositiveInteger(rawWidth) || !isPositiveInteger(rawHeight)) return null;
  return { width: rawWidth, height: rawHeight };
}

function parsePages(rawPages: unknown, pageCount: number): PreviewManifestPage[] | null {
  if (!Array.isArray(rawPages) || rawPages.length > pageCount) return null;

  const pages: PreviewManifestPage[] = [];
  let prev = 0;
  for (const entry of rawPages) {
    if (!isRecord(entry) || !isPositiveInteger(entry.number) || entry.number <= prev) return null;
    const dims = parseDimensions(entry.width, entry.height);
    if (!dims) return null;
    pages.push({ number: entry.number, ...dims });
    prev = entry.number;
  }
  return pages;
}

function parseVariants(rawVariants: unknown): PreviewVariant[] | null {
  if (!Array.isArray(rawVariants)) return null;

  const seen = new Set<PreviewVariant>();
  const variants: PreviewVariant[] = [];
  for (const entry of rawVariants) {
    if (typeof entry !== "string" || !VALID_VARIANTS.has(entry as PreviewVariant)) return null;
    const variant = entry as PreviewVariant;
    if (seen.has(variant)) return null;
    seen.add(variant);
    variants.push(variant);
  }
  return variants;
}

function parseSheets(rawSheets: unknown): PreviewManifestSheet[] | null {
  if (!Array.isArray(rawSheets)) return null;

  const seen = new Set<string>();
  const sheets: PreviewManifestSheet[] = [];
  for (const entry of rawSheets) {
    if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.name !== "string") {
      return null;
    }
    const id = entry.id.trim();
    const name = entry.name.trim();
    if (!id || !name || hasControlChar(id) || hasControlChar(name) || hasUrlScheme(id)) {
      return null;
    }
    if (seen.has(id)) return null;
    seen.add(id);
    sheets.push({ id: entry.id, name: entry.name });
  }
  return sheets;
}

function hasAnyField(raw: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.some((key) => raw[key] !== undefined);
}

function parseDocumentDetails(
  raw: Record<string, unknown>,
  base: PreviewManifest,
): PreviewManifest | null {
  if (hasAnyField(raw, ["width", "height", "variants", "sheets"])) return null;
  const pageCount = raw.page_count === undefined ? 0 : raw.page_count;
  if (!isNonNegativeInteger(pageCount)) return null;
  const pages = raw.pages === undefined ? undefined : parsePages(raw.pages, pageCount);
  if (raw.pages !== undefined && !pages) return null;
  return {
    ...base,
    ...(raw.page_count !== undefined ? { page_count: pageCount } : {}),
    ...(pages ? { pages } : {}),
  };
}

function parseImageDetails(
  raw: Record<string, unknown>,
  base: PreviewManifest,
): PreviewManifest | null {
  if (hasAnyField(raw, ["page_count", "pages", "sheets"])) return null;
  const dims = parseDimensions(raw.width, raw.height);
  if (!dims) return null;
  const variants = raw.variants === undefined ? undefined : parseVariants(raw.variants);
  if (raw.variants !== undefined && !variants) return null;
  return {
    ...base,
    ...dims,
    ...(variants ? { variants } : {}),
  };
}

function parseSpreadsheetDetails(
  raw: Record<string, unknown>,
  base: PreviewManifest,
): PreviewManifest | null {
  if (hasAnyField(raw, ["page_count", "pages", "width", "height", "variants"])) return null;
  const sheets = raw.sheets === undefined ? undefined : parseSheets(raw.sheets);
  if (raw.sheets !== undefined && !sheets) return null;
  return {
    ...base,
    ...(sheets ? { sheets } : {}),
  };
}

function parsePlainDetails(
  raw: Record<string, unknown>,
  base: PreviewManifest,
): PreviewManifest | null {
  if (hasAnyField(raw, ["page_count", "pages", "width", "height", "variants", "sheets"])) {
    return null;
  }
  return base;
}

/**
 * Validates and normalizes an untrusted JSON payload into a v1 PreviewManifest.
 * Returns `null` on any contract violation (fail-closed) and strips unknown
 * keys so unexpected fields never enter viewer state.
 */
export function parsePreviewManifest(raw: unknown): PreviewManifest | null {
  if (!isRecord(raw) || raw.schema_version !== PREVIEW_MANIFEST_SCHEMA_VERSION) return null;
  if (
    typeof raw.attachment_id !== "string" ||
    raw.attachment_id.trim() === "" ||
    typeof raw.preview_status !== "string" ||
    !VALID_STATUSES.has(raw.preview_status as PreviewLifecycleState) ||
    typeof raw.preview_kind !== "string" ||
    !VALID_KINDS.has(raw.preview_kind as PreviewKind) ||
    typeof raw.mime_type !== "string" ||
    raw.mime_type.trim() === "" ||
    hasControlChar(raw.mime_type) ||
    typeof raw.file_name !== "string" ||
    hasControlChar(raw.file_name) ||
    !isNonNegativeInteger(raw.size)
  ) {
    return null;
  }

  const base: PreviewManifest = {
    schema_version: PREVIEW_MANIFEST_SCHEMA_VERSION,
    attachment_id: raw.attachment_id,
    preview_status: raw.preview_status as PreviewLifecycleState,
    preview_kind: raw.preview_kind as PreviewKind,
    mime_type: raw.mime_type,
    file_name: raw.file_name,
    size: raw.size,
  };

  switch (base.preview_kind) {
    case "document":
      return parseDocumentDetails(raw, base);
    case "image":
      return parseImageDetails(raw, base);
    case "spreadsheet":
      return parseSpreadsheetDetails(raw, base);
    case "text":
    case "none":
      return parsePlainDetails(raw, base);
  }
}
