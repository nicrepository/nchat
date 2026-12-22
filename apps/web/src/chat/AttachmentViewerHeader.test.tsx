import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import AttachmentViewerShell from "./AttachmentViewerShell";
import type { ChannelAttachment } from "./chatTypes";

const mockContent = vi.hoisted(() => vi.fn());
vi.mock("./filesApi", () => ({
  fetchAttachmentContent: (...args: unknown[]) => mockContent(...args),
}));

const createObjectURL = vi.fn(() => "blob:download-1");
const revokeObjectURL = vi.fn();

function makeAttachment(overrides: Partial<ChannelAttachment> = {}): ChannelAttachment {
  return {
    id: "att-1",
    filename: "Orçamento.pdf",
    contentType: "application/pdf",
    size: 2_457_600,
    status: "clean",
    previewStatus: "ready",
    createdAt: "2026-12-22T10:44:00.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  mockContent.mockReset().mockResolvedValue(new Blob(["pdf-bytes"]));
  createObjectURL.mockClear();
  revokeObjectURL.mockClear();
  vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL });
});

afterEach(() => {
  document.body.style.overflow = "";
  vi.unstubAllGlobals();
});

describe("AttachmentViewerShell contextual header and safe actions (#1200)", () => {
  it("renders sender, conversation, timestamp, single-line excerpt, type, and size", () => {
    render(
      <AttachmentViewerShell
        titleId="v-title"
        title="Orçamento.pdf"
        closeLabel="Fechar visualização"
        attachment={makeAttachment()}
        context={{
          sender: { id: "u-1", displayName: "Caio Almeida" },
          workspaceId: "ws-1",
          conversationLabel: "#infraestrutura",
          sentAt: "2026-12-22T10:44:00.000Z",
          messageExcerpt:
            "Segue a **proposta** para @[Ana](mention:user:11111111-1111-4111-8111-111111111111)",
        }}
        onClose={vi.fn()}
      >
        <div>Conteúdo</div>
      </AttachmentViewerShell>,
    );

    expect(screen.getByRole("heading", { name: "Orçamento.pdf" })).toBeInTheDocument();
    expect(screen.getByText("Caio Almeida")).toBeInTheDocument();
    expect(screen.getByText("#infraestrutura")).toBeInTheDocument();
    expect(screen.getByText("PDF")).toBeInTheDocument();
    expect(screen.getByText("2,3 MB")).toBeInTheDocument();
    expect(screen.getByText("Segue a proposta para @Ana")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ir para mensagem" })).not.toBeInTheDocument();
  });

  it("closes viewer and jumps to the source message when clicking Ir para mensagem", async () => {
    const onClose = vi.fn();
    const onJumpToMessage = vi.fn();
    const user = userEvent.setup();
    render(
      <AttachmentViewerShell
        titleId="v-title"
        title="Orçamento.pdf"
        closeLabel="Fechar visualização"
        attachment={makeAttachment()}
        context={{
          sender: { displayName: "Caio Almeida" },
          conversationLabel: "#infraestrutura",
          onJumpToMessage,
        }}
        onClose={onClose}
      >
        <div>Conteúdo</div>
      </AttachmentViewerShell>,
    );

    await user.click(screen.getByRole("button", { name: "Ir para mensagem" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onJumpToMessage).toHaveBeenCalledTimes(1);
  });

  it("offers download only for clean attachments and revokes the object URL", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <AttachmentViewerShell
        titleId="v-title"
        title="Orçamento.pdf"
        closeLabel="Fechar visualização"
        attachment={makeAttachment({ status: "pending_scan" })}
        onClose={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: /Baixar/i })).not.toBeInTheDocument();

    rerender(
      <AttachmentViewerShell
        titleId="v-title"
        title="Orçamento.pdf"
        closeLabel="Fechar visualização"
        attachment={makeAttachment({ status: "rejected" })}
        onClose={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: /Baixar/i })).not.toBeInTheDocument();

    rerender(
      <AttachmentViewerShell
        titleId="v-title"
        title="Orçamento.pdf"
        closeLabel="Fechar visualização"
        attachment={makeAttachment({ status: "clean" })}
        onClose={vi.fn()}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Baixar Orçamento.pdf" }));
    await waitFor(() => expect(mockContent).toHaveBeenCalledWith("att-1"));
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith("blob:download-1"));
  });

  it("shows download failure alert without closing the viewer", async () => {
    const onClose = vi.fn();
    mockContent.mockRejectedValueOnce(new Error("403"));
    const user = userEvent.setup();
    render(
      <AttachmentViewerShell
        titleId="v-title"
        title="Orçamento.pdf"
        closeLabel="Fechar visualização"
        attachment={makeAttachment()}
        onClose={onClose}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Baixar Orçamento.pdf" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Não foi possível baixar o arquivo.",
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  it("opens safe details popover without storage URLs and handles layered Escape + outside click", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(
      <AttachmentViewerShell
        titleId="v-title"
        title="Orçamento.pdf"
        closeLabel="Fechar visualização"
        attachment={
          {
            ...makeAttachment(),
            storageUrl: "https://storage.internal/secret/path",
          } as ChannelAttachment
        }
        context={{
          sender: { displayName: "Caio Almeida" },
          conversationLabel: "#infraestrutura",
        }}
        onClose={onClose}
      >
        <div>Palco do documento</div>
      </AttachmentViewerShell>,
    );

    const detailsBtn = screen.getByRole("button", { name: "Detalhes do arquivo" });
    expect(detailsBtn).toHaveAttribute("aria-expanded", "false");

    await user.click(detailsBtn);
    expect(detailsBtn).toHaveAttribute("aria-expanded", "true");
    const region = screen.getByRole("region", { name: "Detalhes do arquivo" });
    expect(region).toHaveTextContent("Verificado");
    expect(region).toHaveTextContent("Caio Almeida");
    expect(region).toHaveTextContent("#infraestrutura");
    expect(region.textContent).not.toContain("storage.internal");
    expect(region.querySelector("a")).toBeNull();

    // First Escape closes only the details popover and returns focus to trigger.
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("region", { name: "Detalhes do arquivo" })).not.toBeInTheDocument();
    expect(detailsBtn).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();

    // Clicking outside closes the popover without closing the viewer.
    await user.click(detailsBtn);
    expect(screen.getByRole("region", { name: "Detalhes do arquivo" })).toBeInTheDocument();
    await user.click(screen.getByText("Palco do documento"));
    expect(screen.queryByRole("region", { name: "Detalhes do arquivo" })).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    // Escape with popover closed closes the viewer.
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("renders hostile metadata strings strictly as plain text without HTML injection", async () => {
    const hostile = `<img src=x onerror=alert(1)>`;
    const user = userEvent.setup();
    render(
      <AttachmentViewerShell
        titleId="v-title"
        title={hostile}
        closeLabel="Fechar visualização"
        attachment={makeAttachment({ filename: hostile })}
        context={{
          sender: { displayName: hostile },
          conversationLabel: hostile,
          messageExcerpt: `${hostile}\u202E`,
        }}
        onClose={vi.fn()}
      />,
    );

    const dialog = screen.getByRole("dialog");
    expect(dialog.querySelector('img[src="x"]')).toBeNull();
    expect(screen.getByRole("heading", { name: hostile })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Detalhes do arquivo" }));
    const region = screen.getByRole("region", { name: "Detalhes do arquivo" });
    expect(region.querySelector('img[src="x"]')).toBeNull();
    expect(region).toHaveTextContent(hostile);
  });
});
