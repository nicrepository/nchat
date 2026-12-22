/**
 * Pure contextual metadata and safe detail formatting for the unified
 * Attachment Viewer header (issue #1200, epic #806).
 *
 * Security: every returned value is plain text built strictly from an
 * allowlist of non-sensitive fields. No storage URLs, signed URLs, bucket
 * paths, or internal identifiers are ever surfaced here.
 */

import type { ChannelAttachment } from "./chatTypes";
import { formatFileSize } from "./conversationDetailsDisplay";
import { formatDayLabel, formatTime } from "./messageDisplay";

export interface AttachmentViewerSender {
  id?: string;
  displayName: string;
  avatarUrl?: string | null;
  isIntegration?: boolean;
}

export interface AttachmentViewerContextMeta {
  sender?: AttachmentViewerSender;
  conversationLabel?: string;
  sentAt?: string;
  messageExcerpt?: string;
  workspaceId?: string;
  onJumpToMessage?: () => void;
}

export interface AttachmentDetailRow {
  label: string;
  value: string;
}

const MENTION_TOKEN_RE = /@\[((?:\\.|[^\\[\]])+)]\(mention:(?:user|channel|all):[0-9a-f-]{36}\)/gi;
const EXTENSION_RE = /\.([a-z0-9]{1,5})$/i;
const INLINE_MARKDOWN_RE = /\*\*|~~|`/g;
const WHITESPACE_RUN_RE = /\s+/g;

const SCAN_STATUS_LABELS: Record<ChannelAttachment["status"], string> = {
  clean: "Verificado",
  pending_scan: "Em análise",
  rejected: "Reprovado",
};

const MIME_TYPE_LABELS: ReadonlyArray<readonly [string, string]> = [
  ["application/pdf", "PDF"],
  ["text/csv", "CSV"],
  ["text/tab-separated-values", "TSV"],
  ["text/plain", "TXT"],
  ["text/markdown", "MD"],
  ["application/rtf", "RTF"],
  ["text/rtf", "RTF"],
];

function isUnsafeDisplayCodePoint(code: number): boolean {
  if (code <= 0x1f || code === 0x7f) return true;
  if (code >= 0x202a && code <= 0x202e) return true;
  if (code >= 0x2066 && code <= 0x2069) return true;
  return code === 0x200e || code === 0x200f || code === 0x061c;
}

function stripUnsafeChars(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (isUnsafeDisplayCodePoint(code)) {
      out += ch === "\n" || ch === "\r" || ch === "\t" ? " " : "";
    } else {
      out += ch;
    }
  }
  return out;
}

function unescapeMentionLabel(label: string): string {
  return label.replace(/\\([\\@[\]()])/g, "$1");
}

function cleanPlainText(raw: string | undefined): string {
  if (!raw) return "";
  return stripUnsafeChars(raw).replace(WHITESPACE_RUN_RE, " ").trim();
}

/**
 * Formats an ISO timestamp into "Hoje às 10:44", "Ontem às 09:12", or
 * "12 de janeiro de 2024 às 14:30". Returns "" when missing or invalid.
 */
export function formatAttachmentViewerTimestamp(iso: string | undefined): string {
  if (!iso) return "";
  const day = formatDayLabel(iso);
  const time = formatTime(iso);
  if (!day || !time) return "";
  return `${day} às ${time}`;
}

/**
 * Derives a short human-readable type label from filename extension or MIME type.
 */
export function formatAttachmentTypeLabel(filename: string, contentType: string): string {
  const ext = EXTENSION_RE.exec(filename.trim())?.[1];
  if (ext) return ext.toUpperCase();

  const normalizedMime = contentType.trim().toLowerCase().split(";")[0];
  for (const [mime, label] of MIME_TYPE_LABELS) {
    if (normalizedMime === mime) return label;
  }
  if (normalizedMime.startsWith("image/")) return "Imagem";
  if (normalizedMime.startsWith("video/")) return "Vídeo";
  if (normalizedMime.startsWith("audio/")) return "Áudio";
  if (normalizedMime.startsWith("text/")) return "Texto";
  if (normalizedMime.includes("spreadsheet") || normalizedMime.includes("excel")) {
    return "Planilha";
  }
  if (normalizedMime.includes("wordprocessing") || normalizedMime.includes("opendocument.text")) {
    return "Documento";
  }
  if (normalizedMime.includes("presentation")) return "Apresentação";
  return "Arquivo";
}

/**
 * Turns a message body into a safe, single-line excerpt for the viewer header.
 * Resolves canonical mention tokens to `@Label`, strips simple markdown markers
 * and Unicode bidi/control characters, and truncates cleanly with ellipsis.
 */
export function formatMessageExcerpt(bodyText: string | undefined, maxChars = 140): string {
  if (!bodyText || maxChars <= 0) return "";
  const withoutTokens = bodyText.replace(MENTION_TOKEN_RE, (_match, rawLabel: string) => {
    return `@${unescapeMentionLabel(rawLabel)}`;
  });
  const cleaned = cleanPlainText(withoutTokens.replace(INLINE_MARKDOWN_RE, ""));
  if (!cleaned) return "";
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) return cleaned;
  return `${chars.slice(0, maxChars).join("").trimEnd()}…`;
}

/**
 * Formats a conversation display label for the viewer header, prefixing `#` for
 * channels when not already present.
 */
export function formatConversationContextLabel(
  kind: "channel" | "dm",
  name: string | undefined,
): string {
  const trimmed = cleanPlainText(name);
  if (!trimmed) return "";
  if (kind === "channel" && !trimmed.startsWith("#")) {
    return `#${trimmed}`;
  }
  return trimmed;
}

/**
 * Maps an attachment scan verdict to the product's standard Portuguese label.
 */
export function attachmentScanStatusLabel(status: ChannelAttachment["status"]): string {
  return SCAN_STATUS_LABELS[status];
}

function pushDetailRow(rows: AttachmentDetailRow[], label: string, value: string): void {
  const trimmed = value.trim();
  if (trimmed) rows.push({ label, value: trimmed });
}

function formatMimeDetail(filename: string, contentType: string): string {
  const typeLabel = formatAttachmentTypeLabel(filename, contentType);
  const mime = cleanPlainText(contentType);
  if (mime && typeLabel !== mime) {
    return `${typeLabel} (${mime})`;
  }
  return typeLabel;
}

/**
 * Builds an allowlisted list of safe metadata rows for the details popover.
 * Never includes storage URLs, signed URLs, bucket paths, or internal IDs.
 */
export function buildSafeAttachmentDetails(
  attachment: ChannelAttachment,
  context?: AttachmentViewerContextMeta,
): AttachmentDetailRow[] {
  const rows: AttachmentDetailRow[] = [];
  pushDetailRow(rows, "Arquivo", cleanPlainText(attachment.filename) || "Arquivo");
  pushDetailRow(rows, "Tipo", formatMimeDetail(attachment.filename, attachment.contentType));
  pushDetailRow(rows, "Tamanho", formatFileSize(attachment.size));
  pushDetailRow(rows, "Verificação", attachmentScanStatusLabel(attachment.status));
  pushDetailRow(rows, "Enviado por", cleanPlainText(context?.sender?.displayName));
  pushDetailRow(rows, "Conversa", cleanPlainText(context?.conversationLabel));
  pushDetailRow(
    rows,
    "Data",
    formatAttachmentViewerTimestamp(context?.sentAt || attachment.createdAt),
  );
  return rows;
}
