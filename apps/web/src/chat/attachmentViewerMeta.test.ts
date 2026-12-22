import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  attachmentScanStatusLabel,
  buildSafeAttachmentDetails,
  formatAttachmentTypeLabel,
  formatAttachmentViewerTimestamp,
  formatConversationContextLabel,
  formatMessageExcerpt,
} from "./attachmentViewerMeta";
import type { ChannelAttachment } from "./chatTypes";

function makeAttachment(overrides: Partial<ChannelAttachment> = {}): ChannelAttachment {
  return {
    id: "att-secret-internal-id",
    filename: "orcamento.pdf",
    contentType: "application/pdf",
    size: 2_457_600,
    status: "clean",
    previewStatus: "ready",
    createdAt: "2026-12-22T10:44:00.000Z",
    ...overrides,
  };
}

describe("formatAttachmentViewerTimestamp", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-22T15:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("formats today, yesterday, and older dates cleanly", () => {
    expect(formatAttachmentViewerTimestamp("2026-12-22T13:44:00.000Z")).toMatch(
      /^Hoje às \d{2}:\d{2}$/,
    );
    expect(formatAttachmentViewerTimestamp("2026-12-21T13:12:00.000Z")).toMatch(
      /^Ontem às \d{2}:\d{2}$/,
    );
    expect(formatAttachmentViewerTimestamp("2026-01-12T17:30:00.000Z")).toMatch(
      /^12 de janeiro de 2026 às \d{2}:\d{2}$/,
    );
  });

  it("returns empty string for missing or invalid timestamps", () => {
    expect(formatAttachmentViewerTimestamp(undefined)).toBe("");
    expect(formatAttachmentViewerTimestamp("")).toBe("");
    expect(formatAttachmentViewerTimestamp("not-a-date")).toBe("");
  });
});

describe("formatAttachmentTypeLabel", () => {
  it("extracts uppercase extension when present", () => {
    expect(formatAttachmentTypeLabel("planilha.xlsx", "application/octet-stream")).toBe("XLSX");
    expect(formatAttachmentTypeLabel("nota.csv", "text/csv")).toBe("CSV");
    expect(formatAttachmentTypeLabel("foto.png", "image/png")).toBe("PNG");
    expect(
      formatAttachmentTypeLabel(
        "doc.docx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ),
    ).toBe("DOCX");
  });

  it("falls back to MIME type categories and Arquivo when unknown", () => {
    expect(formatAttachmentTypeLabel("sem-extensao", "application/pdf")).toBe("PDF");
    expect(formatAttachmentTypeLabel("sem-extensao", "image/webp")).toBe("Imagem");
    expect(formatAttachmentTypeLabel("sem-extensao", "video/mp4")).toBe("Vídeo");
    expect(formatAttachmentTypeLabel("sem-extensao", "audio/ogg")).toBe("Áudio");
    expect(formatAttachmentTypeLabel("sem-extensao", "text/plain; charset=utf-8")).toBe("TXT");
    expect(formatAttachmentTypeLabel("sem-extensao", "text/x-log")).toBe("Texto");
    expect(
      formatAttachmentTypeLabel(
        "sem-extensao",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      ),
    ).toBe("Planilha");
    expect(
      formatAttachmentTypeLabel(
        "sem-extensao",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ),
    ).toBe("Documento");
    expect(
      formatAttachmentTypeLabel(
        "sem-extensao",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      ),
    ).toBe("Apresentação");
    expect(formatAttachmentTypeLabel("sem-extensao", "application/octet-stream")).toBe("Arquivo");
  });
});

describe("formatMessageExcerpt", () => {
  it("resolves canonical mention tokens, removes simple markdown, and collapses whitespace", () => {
    const raw =
      "Oi @[Ana \\[TI\\]](mention:user:11111111-1111-4111-8111-111111111111)\nsegue **proposta** e `anexo` para @[all](mention:all:00000000-0000-0000-0000-000000000000)";
    expect(formatMessageExcerpt(raw)).toBe("Oi @Ana [TI] segue proposta e anexo para @all");
  });

  it("strips control and Unicode bidirectional override characters", () => {
    expect(formatMessageExcerpt("ok\u202Eevil\u2066text\x00!\u200F")).toBe("okeviltext!");
  });

  it("truncates long text with ellipsis and returns empty for blank inputs", () => {
    expect(formatMessageExcerpt("   \n\t  ")).toBe("");
    expect(formatMessageExcerpt(undefined)).toBe("");
    expect(formatMessageExcerpt("abcdef", 4)).toBe("abcd…");
    expect(formatMessageExcerpt("abc", 0)).toBe("");
  });
});

describe("formatConversationContextLabel", () => {
  it("prefixes channels with # once and leaves DMs intact", () => {
    expect(formatConversationContextLabel("channel", "infraestrutura")).toBe("#infraestrutura");
    expect(formatConversationContextLabel("channel", "#geral")).toBe("#geral");
    expect(formatConversationContextLabel("dm", "Ana Souza")).toBe("Ana Souza");
    expect(formatConversationContextLabel("channel", "  ")).toBe("");
  });
});

describe("attachmentScanStatusLabel and buildSafeAttachmentDetails", () => {
  it("maps all scan statuses to product labels", () => {
    expect(attachmentScanStatusLabel("clean")).toBe("Verificado");
    expect(attachmentScanStatusLabel("pending_scan")).toBe("Em análise");
    expect(attachmentScanStatusLabel("rejected")).toBe("Reprovado");
  });

  it("returns only allowlisted metadata without storage URLs or internal IDs", () => {
    const hostileAttachment = {
      ...makeAttachment(),
      storageUrl: "https://s3.internal/bucket/secret-key",
      bucket: "nchat-private",
      objectKey: "ws/123/file.pdf",
    } as ChannelAttachment;

    const rows = buildSafeAttachmentDetails(hostileAttachment, {
      sender: { id: "user-1", displayName: "Caio Almeida" },
      conversationLabel: "#infraestrutura",
      sentAt: "2026-12-22T10:44:00.000Z",
    });

    expect(rows.map((r) => r.label)).toEqual([
      "Arquivo",
      "Tipo",
      "Tamanho",
      "Verificação",
      "Enviado por",
      "Conversa",
      "Data",
    ]);

    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain("s3.internal");
    expect(serialized).not.toContain("nchat-private");
    expect(serialized).not.toContain("objectKey");
    expect(serialized).not.toContain("att-secret-internal-id");
    expect(serialized).not.toContain("user-1");
  });

  it("omits empty optional rows cleanly", () => {
    const rows = buildSafeAttachmentDetails(
      makeAttachment({ filename: "", contentType: "", size: -1, createdAt: "" }),
    );
    expect(rows.map((r) => r.label)).toEqual(["Arquivo", "Tipo", "Verificação"]);
    expect(rows[0].value).toBe("Arquivo");
    expect(rows[1].value).toBe("Arquivo");
    expect(rows[2].value).toBe("Verificado");
  });
});
