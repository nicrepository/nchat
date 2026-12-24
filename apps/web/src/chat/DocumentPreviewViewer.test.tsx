/**
 * DocumentPreviewViewer tests (task #494).
 *
 * The shell (portal, dialog semantics, focus trap, Escape, backdrop click) is
 * the same pattern AttachmentLightbox already covers; these tests focus on
 * what is specific here: the manifest-driven pages/sheets branch, pagination,
 * zoom, and the download action's idle/loading/failed states.
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import DocumentPreviewViewer from "./DocumentPreviewViewer";
import type { ChannelAttachment } from "./chatTypes";
import type { DocumentPreviewManifest, DocumentPreviewSheet } from "./filesApi";

const mockManifest = vi.hoisted(() => vi.fn());
const mockPage = vi.hoisted(() => vi.fn());
const mockSheet = vi.hoisted(() => vi.fn());
const mockContent = vi.hoisted(() => vi.fn());
vi.mock("./filesApi", () => ({
  fetchDocumentPreviewManifest: (...args: unknown[]) => mockManifest(...args),
  fetchDocumentPreviewPage: (...args: unknown[]) => mockPage(...args),
  fetchDocumentPreviewSheet: (...args: unknown[]) => mockSheet(...args),
  fetchAttachmentContent: (...args: unknown[]) => mockContent(...args),
}));

const createObjectURL = vi.fn();
const revokeObjectURL = vi.fn();
const onClose = vi.fn();

function attachment(overrides: Partial<ChannelAttachment> = {}): ChannelAttachment {
  return {
    id: "att-1",
    filename: "relatorio.pdf",
    contentType: "application/pdf",
    size: 4096,
    status: "clean",
    previewStatus: "ready",
    createdAt: "2026-07-15T12:00:00.000Z",
    ...overrides,
  };
}

function pagesManifest(overrides: Partial<DocumentPreviewManifest> = {}): DocumentPreviewManifest {
  return {
    attachmentId: "att-1",
    kind: "pages",
    pageCount: 3,
    labels: ["1", "2", "3"],
    ...overrides,
  };
}

function sheetsManifest(overrides: Partial<DocumentPreviewManifest> = {}): DocumentPreviewManifest {
  return {
    attachmentId: "att-1",
    kind: "sheets",
    pageCount: 1,
    labels: ["Planilha"],
    ...overrides,
  };
}

function sheet(overrides: Partial<DocumentPreviewSheet> = {}): DocumentPreviewSheet {
  return {
    columns: ["A", "B"],
    rows: [["1", "2"]],
    truncatedRows: false,
    truncatedColumns: false,
    totalRowsRead: 1,
    ...overrides,
  };
}

beforeEach(() => {
  mockManifest.mockReset();
  mockPage.mockReset().mockResolvedValue(new Blob(["page-bytes"], { type: "image/jpeg" }));
  mockSheet.mockReset().mockResolvedValue(sheet());
  mockContent.mockReset().mockResolvedValue(new Blob(["file-bytes"]));
  onClose.mockReset();
  createObjectURL.mockReset();
  revokeObjectURL.mockReset();
  let created = 0;
  createObjectURL.mockImplementation(() => `blob:doc-${++created}`);
  vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("shell", () => {
  it("renders into document.body as a labelled dialog and focuses Fechar", async () => {
    mockManifest.mockResolvedValue(pagesManifest());
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog.parentElement?.parentElement).toBe(document.body);
    expect(screen.getByText("relatorio.pdf")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Fechar visualização" })).toHaveFocus();
  });

  it("closes on Escape, on a backdrop click, and on the Fechar button", async () => {
    mockManifest.mockResolvedValue(pagesManifest());
    const user = userEvent.setup();
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);

    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);

    onClose.mockClear();
    await user.click(screen.getByRole("dialog").parentElement as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(1);

    onClose.mockClear();
    await user.click(screen.getByRole("button", { name: "Fechar visualização" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not close on a click inside the dialog", async () => {
    mockManifest.mockResolvedValue(pagesManifest());
    const user = userEvent.setup();
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);

    await user.click(screen.getByRole("dialog"));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("cycles focus with Tab between the first and last control", async () => {
    mockManifest.mockResolvedValue(pagesManifest());
    const user = userEvent.setup();
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);
    await waitFor(() => expect(mockPage).toHaveBeenCalled());

    const buttons = screen.getAllByRole("button");
    const first = buttons[0];
    const last = screen.getByRole("region", { name: "Páginas do PDF" });
    last.focus();
    await user.tab();
    expect(first).toHaveFocus();
    await user.tab({ shift: true });
    expect(last).toHaveFocus();
  });
});

describe("pages", () => {
  it("fetches and shows the first page, with pagination enabled at the bounds", async () => {
    mockManifest.mockResolvedValue(pagesManifest());
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);

    await waitFor(() => expect(mockPage).toHaveBeenCalledWith("att-1", 1, expect.any(AbortSignal)));
    expect(screen.getByText("Página 1 de 3")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Página anterior" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Próxima página" })).toBeEnabled();
  });

  it("navigates to the next and previous page on click", async () => {
    mockManifest.mockResolvedValue(pagesManifest());
    const user = userEvent.setup();
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);
    await waitFor(() => expect(mockPage).toHaveBeenCalledWith("att-1", 1, expect.any(AbortSignal)));

    await user.click(screen.getByRole("button", { name: "Próxima página" }));
    await waitFor(() => expect(mockPage).toHaveBeenCalledWith("att-1", 2, expect.any(AbortSignal)));
    expect(screen.getByText("Página 2 de 3")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Página anterior" }));
    await waitFor(() => expect(mockPage).toHaveBeenCalledWith("att-1", 1, expect.any(AbortSignal)));
  });

  it("disables Próxima página on the last page", async () => {
    mockManifest.mockResolvedValue(pagesManifest({ pageCount: 1 }));
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);
    await waitFor(() => expect(mockPage).toHaveBeenCalled());

    expect(screen.getByRole("button", { name: "Próxima página" })).toBeDisabled();
  });

  it("keeps single-page navigation and errors for Office documents", async () => {
    mockManifest.mockResolvedValue(pagesManifest());
    const user = userEvent.setup();
    render(
      <DocumentPreviewViewer
        attachment={attachment({
          contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        })}
        onClose={onClose}
      />,
    );
    expect(await screen.findByRole("img", { name: "1" })).toBeVisible();
    expect(mockPage).toHaveBeenCalledTimes(1);
    mockPage.mockRejectedValue(new Error("boom"));
    await user.click(screen.getByRole("button", { name: "Próxima página" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Não foi possível carregar a pré-visualização.",
    );
  });

  it("zooms in and out within bounds", async () => {
    mockManifest.mockResolvedValue(pagesManifest());
    const user = userEvent.setup();
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);
    await waitFor(() => expect(mockPage).toHaveBeenCalled());

    expect(screen.getByText("100%")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Aumentar zoom" }));
    expect(screen.getByText("125%")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Reduzir zoom" }));
    expect(screen.getByText("100%")).toBeInTheDocument();
  });

  it("shows a manifest fetch failure as an alert", async () => {
    mockManifest.mockRejectedValue(new Error("boom"));
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);

    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });
});

describe("continuous PDF", () => {
  it("reserves every page but does not fetch or announce pages outside the reading area", async () => {
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      },
    );
    mockManifest.mockResolvedValue(pagesManifest({ pageCount: 20 }));
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);
    const canvas = await screen.findByRole("region", { name: "Páginas do PDF" });
    expect(canvas.childElementCount).toBe(20);
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(mockPage).not.toHaveBeenCalled();
  });

  it("shows the pages in order without a click and follows scrolling in both directions", async () => {
    mockManifest.mockResolvedValue(pagesManifest());
    render(
      <DocumentPreviewViewer
        attachment={attachment({ contentType: "Application/PDF; version=1.7" })}
        onClose={onClose}
      />,
    );
    await screen.findByRole("img", { name: "Página 3" });
    const canvas = screen.getByRole("region", { name: "Páginas do PDF" });
    expect(screen.getAllByRole("img").map((image) => image.getAttribute("alt"))).toEqual([
      "Página 1",
      "Página 2",
      "Página 3",
    ]);
    expect(mockContent).not.toHaveBeenCalled();
    Object.defineProperties(canvas, {
      clientHeight: { value: 400 },
      scrollHeight: { value: 1800 },
    });
    for (const [index, page] of Array.from(canvas.children).entries()) {
      vi.spyOn(page, "getBoundingClientRect").mockImplementation(
        () => new DOMRect(0, index * 600 - canvas.scrollTop, 400, 600),
      );
    }
    for (const [scrollTop, current] of [
      [610, 2],
      [1400, 3],
      [0, 1],
    ]) {
      fireEvent.scroll(canvas, { target: { scrollTop } });
      expect(screen.getByText(`Página ${current} de 3`)).toBeVisible();
    }
    const scrollTo = vi.fn();
    Object.defineProperty(canvas, "scrollTo", { value: scrollTo });
    fireEvent.scroll(canvas, { target: { scrollTop: 900 } });
    await userEvent.click(screen.getByRole("button", { name: "Aumentar zoom" }));
    expect(scrollTo).toHaveBeenCalledWith({ top: 900 });
    expect(mockPage).toHaveBeenCalledTimes(3);
  });

  it.each([
    { pageCount: 0 },
    { pageCount: 1.5 },
    { pageCount: 21 },
    { kind: "sheets" as const },
    { attachmentId: "another" },
  ])("rejects an invalid preview %o before requesting bytes", async (overrides) => {
    mockManifest.mockResolvedValue(pagesManifest(overrides));
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(mockPage).not.toHaveBeenCalled();
    expect(mockSheet).not.toHaveBeenCalled();
    expect(mockContent).not.toHaveBeenCalled();
  });

  it("rejects active content, retries only that page and handles decode failure", async () => {
    const user = userEvent.setup();
    mockManifest.mockResolvedValue(pagesManifest({ pageCount: 2 }));
    mockPage.mockResolvedValueOnce(new Blob(["invalid"], { type: "image/svg+xml" }));
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);
    const sibling = await screen.findByRole("img", { name: "Página 2" });
    expect(await screen.findByRole("alert")).toHaveTextContent("página 1");
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Tentar novamente" }));
    expect(screen.getByRole("region", { name: "Páginas do PDF" })).toHaveFocus();
    const image = await screen.findByRole("img", { name: "Página 1" });
    expect(mockPage).toHaveBeenCalledTimes(3);
    expect(mockPage).toHaveBeenLastCalledWith("att-1", 1, expect.any(AbortSignal));
    fireEvent.error(image);
    expect(screen.getByRole("alert")).toHaveTextContent("página 1");
    expect(sibling).toBeVisible();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:doc-2");
  });

  it("revokes loaded pages and cancels pending requests when closed", async () => {
    mockManifest.mockResolvedValue(pagesManifest({ pageCount: 2 }));
    mockPage.mockReturnValueOnce(new Promise(() => {}));
    const { unmount } = render(
      <DocumentPreviewViewer attachment={attachment()} onClose={onClose} />,
    );
    expect(await screen.findByRole("img", { name: "Página 2" })).toBeVisible();
    expect(screen.getByRole("progressbar", { name: "Carregando página 1…" })).toBeVisible();
    const signal = mockPage.mock.calls[0][2];
    expect(signal.aborted).toBe(false);
    unmount();
    expect(signal.aborted).toBe(true);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:doc-1");
  });
});

describe("sheets", () => {
  it("fetches and renders the table instead of pagination controls", async () => {
    mockManifest.mockResolvedValue(sheetsManifest());
    render(
      <DocumentPreviewViewer
        attachment={attachment({ contentType: "text/csv", filename: "report.csv" })}
        onClose={onClose}
      />,
    );

    await waitFor(() =>
      expect(mockSheet).toHaveBeenCalledWith("att-1", 1, expect.any(AbortSignal)),
    );
    expect(screen.getByText("Planilha")).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "A" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "1" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Próxima página" })).not.toBeInTheDocument();
  });

  it("shows a truncation note when the sheet was cut", async () => {
    mockManifest.mockResolvedValue(sheetsManifest());
    mockSheet.mockResolvedValue(sheet({ truncatedRows: true, truncatedColumns: true }));
    render(
      <DocumentPreviewViewer
        attachment={attachment({ contentType: "text/csv", filename: "report.csv" })}
        onClose={onClose}
      />,
    );

    expect(await screen.findByRole("status")).toHaveTextContent(/linhas/);
  });

  it("shows an alert when the sheet fetch fails", async () => {
    mockManifest.mockResolvedValue(sheetsManifest());
    mockSheet.mockRejectedValue(new Error("boom"));
    render(
      <DocumentPreviewViewer
        attachment={attachment({ contentType: "text/csv", filename: "report.csv" })}
        onClose={onClose}
      />,
    );

    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });
});

describe("download", () => {
  it("downloads the file and revokes the object URL", async () => {
    mockManifest.mockResolvedValue(pagesManifest());
    const user = userEvent.setup();
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);
    await waitFor(() => expect(mockPage).toHaveBeenCalled());

    await user.click(screen.getByRole("button", { name: "Baixar relatorio.pdf" }));
    await waitFor(() => expect(mockContent).toHaveBeenCalledWith("att-1"));
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalled());
  });

  it("shows Baixando… while the download is in flight and disables the button", async () => {
    mockManifest.mockResolvedValue(pagesManifest());
    mockContent.mockReturnValue(new Promise(() => {}));
    const user = userEvent.setup();
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);
    await waitFor(() => expect(mockPage).toHaveBeenCalled());

    await user.click(screen.getByRole("button", { name: "Baixar relatorio.pdf" }));
    expect(await screen.findByRole("button", { name: "Baixar relatorio.pdf" })).toBeDisabled();
    expect(screen.getByText("Baixando…")).toBeInTheDocument();
  });

  it("shows an inline error note when the download fails, without closing the viewer", async () => {
    mockManifest.mockResolvedValue(pagesManifest());
    mockContent.mockRejectedValue(new Error("boom"));
    const user = userEvent.setup();
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);
    await waitFor(() => expect(mockPage).toHaveBeenCalled());

    await user.click(screen.getByRole("button", { name: "Baixar relatorio.pdf" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Não foi possível baixar o arquivo.",
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  it("renders contextual header metadata and jumps to the source message", async () => {
    mockManifest.mockResolvedValue(pagesManifest());
    const onJumpToMessage = vi.fn();
    const user = userEvent.setup();
    render(
      <DocumentPreviewViewer
        attachment={attachment()}
        context={{
          sender: { id: "u-1", displayName: "Caio Almeida" },
          conversationLabel: "#infraestrutura",
          messageExcerpt: "Segue o relatório final.",
          onJumpToMessage,
        }}
        onClose={onClose}
      />,
    );
    await waitFor(() => expect(mockPage).toHaveBeenCalled());

    expect(screen.getByText("Caio Almeida")).toBeInTheDocument();
    expect(screen.getByText("#infraestrutura")).toBeInTheDocument();
    expect(screen.getByText("Segue o relatório final.")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Ir para mensagem" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onJumpToMessage).toHaveBeenCalledTimes(1);
  });
});
