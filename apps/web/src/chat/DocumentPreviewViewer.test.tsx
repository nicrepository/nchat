/**
 * DocumentPreviewViewer tests (task #494).
 *
 * The shell (portal, dialog semantics, focus trap, Escape, backdrop click) is
 * the same pattern AttachmentLightbox already covers; these tests focus on
 * what is specific here: the manifest-driven pages/sheets branch, reading,
 * zoom, and the download action's idle/loading/failed states.
 */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import DocumentPreviewViewer from "./DocumentPreviewViewer";
import { nativeDocumentCases } from "./attachmentDocumentFixtures";
import type { ChannelAttachment } from "./chatTypes";
import { parseDocumentText } from "./documentText";
import type { DocumentPreviewManifest, DocumentPreviewSheet } from "./filesApi";

const mockManifest = vi.hoisted(() => vi.fn());
const mockPage = vi.hoisted(() => vi.fn());
const mockSheet = vi.hoisted(() => vi.fn());
const mockContent = vi.hoisted(() => vi.fn());
const mockText = vi.hoisted(() => vi.fn());
vi.mock("./filesApi", () => ({
  fetchDocumentPreviewManifest: (...args: unknown[]) => mockManifest(...args),
  fetchDocumentPreviewPage: (...args: unknown[]) => mockPage(...args),
  fetchDocumentPreviewSheet: (...args: unknown[]) => mockSheet(...args),
  fetchAttachmentContent: (...args: unknown[]) => mockContent(...args),
  fetchDocumentPreviewText: (...args: unknown[]) => mockText(...args),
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
    const last = screen.getByRole("region", { name: "Páginas do documento" });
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

  it.each(nativeDocumentCases.filter(({ extension }) => /docx|odt|rtf/.test(extension)))(
    "reads a converted $extension like any other document",
    async ({ extension, contentType }) => {
      mockManifest.mockResolvedValue(pagesManifest({ textLayer: true }));
      mockText.mockResolvedValue(null);
      mockPage.mockImplementation((_id: string, page: number) =>
        page === 2
          ? Promise.reject(new Error("boom"))
          : Promise.resolve(new Blob(["page"], { type: "image/jpeg" })),
      );
      const user = userEvent.setup();
      render(
        <DocumentPreviewViewer
          attachment={attachment({ filename: `ata.${extension}`, contentType })}
          onClose={onClose}
        />,
      );

      expect(await screen.findByRole("img", { name: "Página 1" })).toBeVisible();
      expect(screen.getByRole("region", { name: "Páginas do documento" })).toBeVisible();
      // One page that fails says so in its place and leaves the others readable.
      expect(await screen.findByRole("alert")).toHaveTextContent("página 2");
      await user.keyboard("{Control>}f{/Control}");
      expect(screen.getByRole("textbox", { name: "Pesquisar no documento" })).toHaveFocus();
    },
  );

  it("reads a presentation as slides and says when the file goes on", async () => {
    mockManifest.mockResolvedValue(pagesManifest({ textLayer: true }));
    mockText.mockResolvedValue({ sourcePages: 24, pages: [[], [], []] });
    mockPage.mockImplementation((_id: string, page: number) =>
      page === 2
        ? Promise.reject(new Error("boom"))
        : Promise.resolve(new Blob(["page"], { type: "image/jpeg" })),
    );
    const user = userEvent.setup();
    render(
      <DocumentPreviewViewer
        attachment={attachment({
          filename: "plano.pptx",
          contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        })}
        onClose={onClose}
      />,
    );

    expect(await screen.findByRole("img", { name: "Slide 1" })).toBeVisible();
    expect(screen.getByRole("region", { name: "Slides da apresentação" })).toBeVisible();
    expect(screen.getByText("Slide 1 de 3")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Slide anterior" })).toBeDisabled();
    expect(await screen.findByRole("alert")).toHaveTextContent("o slide 2");
    expect(screen.getByText(/os 3 primeiros slides de 24\. Baixe o arquivo/)).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Slide 1 de 3. Ir para slide" }));
    expect(screen.getByRole("textbox", { name: "Ir para slide" })).toHaveFocus();
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: /^Opções de zoom/ }));
    expect(screen.getByRole("menuitemradio", { name: "Ajustar ao slide" })).toBeChecked();
  });

  it("says nothing about the length of a document shown to its end", async () => {
    mockManifest.mockResolvedValue(pagesManifest({ textLayer: true }));
    mockText.mockResolvedValue({ sourcePages: 3, pages: [[], [], []] });
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);
    await waitFor(() => expect(mockText).toHaveBeenCalled());
    expect(await screen.findByRole("img", { name: "Página 1" })).toBeVisible();
    expect(screen.queryByText(/Esta visualização mostra/)).not.toBeInTheDocument();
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

  it("shows a manifest fetch failure as an alert and loads on a retry", async () => {
    mockManifest.mockRejectedValueOnce(new Error("boom")).mockResolvedValue(pagesManifest());
    const user = userEvent.setup();
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Tentar novamente" }));
    expect(await screen.findByRole("img", { name: "Página 1" })).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("continuous PDF", () => {
  it("virtualizes pages on a long PDF with a bounded DOM and no distant fetches", async () => {
    mockManifest.mockResolvedValue(
      pagesManifest({
        pageCount: 120,
        pages: Array.from({ length: 120 }, (_, i) => ({
          number: i + 1,
          width: i % 2 === 0 ? 905 : 1280,
          height: i % 2 === 0 ? 1280 : 720,
        })),
      }),
    );
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);
    const canvas = await screen.findByRole("region", { name: "Páginas do documento" });
    const stage = screen.getByTestId("pdf-virtual-stage");
    expect(stage).toBeInTheDocument();
    const mounted = canvas.querySelectorAll("[data-pdf-page]");
    expect(mounted.length).toBeGreaterThan(0);
    expect(mounted.length).toBeLessThanOrEqual(12);
    expect(mockPage).not.toHaveBeenCalledWith("att-1", 120, expect.any(AbortSignal));
    expect(mockPage).not.toHaveBeenCalledWith("att-1", 60, expect.any(AbortSignal));
    expect(stage.getAttribute("style")).toContain("height:");
  });

  it("evicts distant pages, revokes their blob URLs, and keeps measured legacy heights", async () => {
    const pages = Array.from({ length: 60 }, (_, i) => ({
      number: i + 1,
      width: 905,
      height: 1280,
    }));
    mockManifest.mockResolvedValue(pagesManifest({ pageCount: 60, pages }));
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);
    const canvas = await screen.findByRole("region", { name: "Páginas do documento" });
    await screen.findByRole("img", { name: "Página 1" });
    expect(canvas.querySelector('[data-pdf-page="1"]')).toBeInTheDocument();

    Object.defineProperties(canvas, {
      clientWidth: { value: 960, configurable: true },
      clientHeight: { value: 700, configurable: true },
    });
    fireEvent.scroll(canvas, { target: { scrollTop: 65_000 } });

    await screen.findByRole("img", { name: "Página 50" });
    expect(canvas.querySelector('[data-pdf-page="1"]')).not.toBeInTheDocument();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:doc-1");
    expect(canvas.querySelectorAll("[data-pdf-page]").length).toBeLessThanOrEqual(12);
  });

  it("compensates scrollTop when a legacy page above the viewport finishes measuring", async () => {
    mockManifest.mockResolvedValue(pagesManifest({ pageCount: 20 }));
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);
    const canvas = await screen.findByRole("region", { name: "Páginas do documento" });
    await screen.findByRole("img", { name: "Página 1" });

    Object.defineProperties(canvas, {
      clientWidth: { value: 960, configurable: true },
      clientHeight: { value: 700, configurable: true },
    });
    // Jump so page 2 starts just above scrollTop while still mounted.
    const initialScrollTop = 1400;
    fireEvent.scroll(canvas, { target: { scrollTop: initialScrollTop } });
    const img1 = await screen.findByRole("img", { name: "Página 1" });
    Object.defineProperties(img1, {
      naturalWidth: { value: 1280, configurable: true },
      naturalHeight: { value: 720, configurable: true },
    });
    fireEvent.load(img1);

    // Page 1 shrank from portrait (1357px) to landscape (540px), pulling scrollTop up by 817px.
    await waitFor(() => expect(canvas.scrollTop).toBe(583));
  });

  it("does not shift scrollTop when a legacy page straddling the viewport top resizes", async () => {
    mockManifest.mockResolvedValue(pagesManifest({ pageCount: 20 }));
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);
    const canvas = await screen.findByRole("region", { name: "Páginas do documento" });
    const img1 = await screen.findByRole("img", { name: "Página 1" });

    Object.defineProperties(canvas, {
      clientWidth: { value: 960, configurable: true },
      clientHeight: { value: 700, configurable: true },
    });
    // Page 1 spans 0..1357px, so scrollTop=400 places it across the viewport top edge.
    const initialScrollTop = 400;
    fireEvent.scroll(canvas, { target: { scrollTop: initialScrollTop } });
    Object.defineProperties(img1, {
      naturalWidth: { value: 1280, configurable: true },
      naturalHeight: { value: 720, configurable: true },
    });
    fireEvent.load(img1);

    await waitFor(() =>
      expect(canvas.querySelector('[data-pdf-page="1"]')?.getAttribute("style")).toContain(
        "height: 540px",
      ),
    );
    expect(canvas.scrollTop).toBe(initialScrollTop);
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
    const canvas = screen.getByRole("region", { name: "Páginas do documento" });
    expect(screen.getAllByRole("img").map((image) => image.getAttribute("alt"))).toEqual([
      "Página 1",
      "Página 2",
      "Página 3",
    ]);
    expect(mockContent).not.toHaveBeenCalled();
    Object.defineProperties(canvas, {
      clientWidth: { value: 960, configurable: true },
      clientHeight: { value: 700, configurable: true },
      scrollHeight: { value: 4200, configurable: true },
    });
    for (const [scrollTop, current] of [
      [1400, 2],
      [3500, 3],
      [0, 1],
    ]) {
      fireEvent.scroll(canvas, { target: { scrollTop } });
      expect(screen.getByText(`Página ${current} de 3`)).toBeVisible();
    }
    const scrollTo = vi.fn();
    Object.defineProperty(canvas, "scrollTo", { value: scrollTo });
    fireEvent.scroll(canvas, { target: { scrollTop: 1400 } });
    await userEvent.click(screen.getByRole("button", { name: "Aumentar zoom" }));
    expect(scrollTo).toHaveBeenCalled();
    expect(mockPage).toHaveBeenCalledTimes(3);
  });

  it("debounces prefetch pages while jumping across a long PDF", async () => {
    mockManifest.mockResolvedValue(pagesManifest({ pageCount: 40 }));
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);
    const canvas = await screen.findByRole("region", { name: "Páginas do documento" });
    mockPage.mockClear();

    vi.useFakeTimers();
    try {
      Object.defineProperties(canvas, {
        clientWidth: { value: 960, configurable: true },
        clientHeight: { value: 700, configurable: true },
      });
      // Quick intermediate jump that stays < 150ms.
      act(() => {
        fireEvent.scroll(canvas, { target: { scrollTop: 14_000 } });
        vi.advanceTimersByTime(50);
      });
      // Settle at page ~25.
      act(() => {
        fireEvent.scroll(canvas, { target: { scrollTop: 34_000 } });
        vi.advanceTimersByTime(200);
      });
      await act(async () => {
        await Promise.resolve();
      });

      const calledPages = mockPage.mock.calls.map((call) => call[1] as number);
      expect(calledPages).not.toContain(14);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { pageCount: 0 },
    { pageCount: 1.5 },
    { pageCount: 1001 },
    { kind: "video" as never },
    { attachmentId: "another" },
    { pages: [{ number: 1, width: 905 }] },
    { pages: [{ number: 99, width: 905, height: 1280 }] },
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
    expect(screen.getByRole("region", { name: "Páginas do documento" })).toHaveFocus();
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

  it("jumps directly via the rail popover, rejects invalid values, and keeps viewer open on Escape", async () => {
    const user = userEvent.setup();
    mockManifest.mockResolvedValue(pagesManifest({ pageCount: 12 }));
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);
    const canvas = await screen.findByRole("region", { name: "Páginas do documento" });
    const scrollTo = vi.fn();
    Object.defineProperty(canvas, "scrollTo", { value: scrollTo });

    const counterButton = screen.getByRole("button", { name: "Página 1 de 12. Ir para página" });
    await user.click(counterButton);
    const input = screen.getByRole("textbox", { name: "Ir para página" });
    expect(input).toHaveFocus();

    mockPage.mockClear();
    await user.clear(input);
    await user.type(input, "99");
    await user.click(screen.getByRole("button", { name: "Ir" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Digite um número entre 1 e 12.");
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(mockPage).not.toHaveBeenCalled();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("textbox", { name: "Ir para página" })).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(counterButton).toHaveFocus();

    await user.click(counterButton);
    const reopened = screen.getByRole("textbox", { name: "Ir para página" });
    await user.clear(reopened);
    await user.type(reopened, "10{Enter}");
    expect(scrollTo).toHaveBeenCalled();
    expect(screen.getByText("Página 10 de 12")).toBeInTheDocument();
  });

  it("supports zoom presets, keyboard shortcuts, and ignores shortcuts inside jump input", async () => {
    const user = userEvent.setup();
    mockManifest.mockResolvedValue(pagesManifest({ pageCount: 10 }));
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);
    const canvas = await screen.findByRole("region", { name: "Páginas do documento" });
    Object.defineProperties(canvas, {
      clientWidth: { value: 1128, configurable: true },
      clientHeight: { value: 640, configurable: true },
    });

    const zoomTrigger = screen.getByRole("button", { name: /Opções de zoom/ });
    await user.click(zoomTrigger);
    expect(screen.getByRole("menuitemradio", { name: /Ajustar à largura/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu", { name: "Opções de zoom" })).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(zoomTrigger).toHaveFocus();

    await user.click(zoomTrigger);
    await user.click(screen.getByRole("menuitemradio", { name: "150%" }));
    expect(screen.getByRole("button", { name: "Opções de zoom (150%)" })).toBeInTheDocument();

    await user.keyboard("0");
    expect(screen.getByRole("button", { name: "Opções de zoom (100%)" })).toBeInTheDocument();

    await user.keyboard("+");
    expect(screen.getByRole("button", { name: "Opções de zoom (125%)" })).toBeInTheDocument();

    await user.keyboard("-");
    expect(screen.getByRole("button", { name: "Opções de zoom (100%)" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Página 1 de 10. Ir para página" }));
    const input = screen.getByRole("textbox", { name: "Ir para página" });
    await user.type(input, "+");
    expect(screen.getByRole("button", { name: "Opções de zoom (100%)" })).toBeInTheDocument();
  });

  it("closes open rail popover when clicking outside and supports fit-page preset", async () => {
    const user = userEvent.setup();
    mockManifest.mockResolvedValue(pagesManifest({ pageCount: 6 }));
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);
    await screen.findByRole("region", { name: "Páginas do documento" });

    const zoomTrigger = screen.getByRole("button", { name: /Opções de zoom/ });
    await user.click(zoomTrigger);
    expect(screen.getByRole("menu", { name: "Opções de zoom" })).toBeInTheDocument();

    await user.click(screen.getByRole("dialog"));
    expect(screen.queryByRole("menu", { name: "Opções de zoom" })).not.toBeInTheDocument();

    await user.click(zoomTrigger);
    await user.click(screen.getByRole("menuitemradio", { name: "Ajustar à página" }));
    expect(zoomTrigger).toHaveAttribute("aria-label", expect.stringMatching(/^Opções de zoom/));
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

  it("zooms the table with the buttons and the keyboard, within bounds", async () => {
    mockManifest.mockResolvedValue(sheetsManifest());
    const user = userEvent.setup();
    render(
      <DocumentPreviewViewer
        attachment={attachment({ contentType: "text/csv", filename: "report.csv" })}
        onClose={onClose}
      />,
    );
    await screen.findByRole("table");

    await user.click(screen.getByRole("button", { name: "Aumentar zoom" }));
    expect(screen.getByText("125%")).toBeInTheDocument();
    await user.keyboard("+++++");
    expect(screen.getByText("250%")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Aumentar zoom" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Reduzir zoom" }));
    expect(screen.getByText("200%")).toBeInTheDocument();
    await user.keyboard("0");
    expect(screen.getByText("100%")).toBeInTheDocument();
    await user.keyboard("-");
    expect(screen.getByText("75%")).toBeInTheDocument();
  });

  it("never shows the table of the document opened before", async () => {
    mockManifest.mockImplementation((id: string) =>
      Promise.resolve(sheetsManifest({ attachmentId: id })),
    );
    const csv = { contentType: "text/csv", filename: "report.csv" };
    const { rerender } = render(
      <DocumentPreviewViewer attachment={attachment(csv)} onClose={onClose} />,
    );
    await screen.findByRole("cell", { name: "1" });
    mockSheet.mockReturnValue(new Promise(() => {}));
    rerender(
      <DocumentPreviewViewer attachment={attachment({ ...csv, id: "att-2" })} onClose={onClose} />,
    );

    await waitFor(() =>
      expect(mockSheet).toHaveBeenLastCalledWith("att-2", 1, expect.any(AbortSignal)),
    );
    expect(screen.queryByRole("cell")).not.toBeInTheDocument();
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

describe("search inside the document", () => {
  const line = (t: string, top: number) => [{ t, b: [1000, top, 4000, 200] }];
  const documentText = (pages: unknown[], sourcePages = pages.length) =>
    parseDocumentText({ version: 1, sourcePages, pages });

  beforeEach(() => {
    mockManifest.mockResolvedValue(pagesManifest({ textLayer: true }));
    mockText
      .mockReset()
      .mockResolvedValue(
        documentText([
          [line("Contrato de serviço", 1000), line("primeiro contrato", 2000)],
          [line("nada", 1000)],
          [line("fim do contrato", 9000)],
        ]),
      );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      measureText: (text: string) => ({ width: text.length * 50 }),
    } as unknown as CanvasRenderingContext2D);
  });

  afterEach(() => vi.restoreAllMocks());

  async function openSearch() {
    const user = userEvent.setup();
    render(<DocumentPreviewViewer attachment={attachment()} onClose={onClose} />);
    const pages = await screen.findByRole("region", { name: "Páginas do documento" });
    pages.focus();
    await user.keyboard("{Control>}f{/Control}");
    const field = screen.getByRole("textbox", { name: "Pesquisar no documento" });
    expect(field).toHaveFocus();
    return { user, pages, field };
  }

  const marks = () => Array.from(document.querySelectorAll("mark"));
  const count = () => document.querySelector(".document-find__count")?.textContent;

  it("walks the results in both directions and marks the current one", async () => {
    const { user, field } = await openSearch();
    await screen.findByText("primeiro contrato");
    await user.type(field, "CONTRATO");
    expect(count()).toBe("1 de 3, página 1");
    expect(marks().map((mark) => mark.className.includes("--current"))).toEqual([
      true,
      false,
      false,
    ]);

    await user.keyboard("{Enter}");
    expect(count()).toBe("2 de 3, página 1");
    await user.click(screen.getByRole("button", { name: "Próximo resultado" }));
    expect(count()).toBe("3 de 3, página 3");
    await user.click(screen.getByRole("button", { name: "Próximo resultado" }));
    expect(count()).toBe("1 de 3, página 1");
    await user.click(screen.getByRole("button", { name: "Resultado anterior" }));
    expect(count()).toBe("3 de 3, página 3");
    field.focus();
    await user.keyboard("{Shift>}{Enter}{/Shift}");
    expect(count()).toBe("2 de 3, página 1");
  });

  it("starts from the page being read", async () => {
    const { user, field } = await openSearch();
    await screen.findByText("primeiro contrato");
    await user.click(screen.getByRole("button", { name: "Próxima página" }));
    await user.type(field, "contrato");
    expect(count()).toBe("3 de 3, página 3");
  });

  it("scrolls to a result that is off the screen", async () => {
    const { user, pages, field } = await openSearch();
    await screen.findByText("primeiro contrato");
    const scrollTo = vi.fn();
    pages.scrollTo = scrollTo;
    await user.type(field, "fim do");
    // Pages 1 and 2 are 960px wide A4 pages, and the result is near the end of page 3.
    expect(scrollTo.mock.lastCall?.[0].top).toBeGreaterThan(2 * 1357);
  });

  it("closes with Escape before the viewer and gives the focus back", async () => {
    const { user, pages } = await openSearch();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("search")).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(pages).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("selects what was typed when it is called again", async () => {
    const { user, field } = await openSearch();
    await user.type(field, "abc");
    await user.click(screen.getByRole("button", { name: "Pesquisar no documento" }));
    expect(field).toHaveFocus();
    await user.keyboard("x");
    expect(field).toHaveValue("x");
  });

  it("answers why nothing can be searched", async () => {
    mockText.mockResolvedValue(documentText([[], []]));
    await openSearch();
    expect(await screen.findByText(/não tem texto para pesquisar/)).toBeInTheDocument();
  });

  it("does not ask for a text the preview does not have", async () => {
    mockManifest.mockResolvedValue(pagesManifest());
    await openSearch();
    expect(screen.getByText(/não está disponível nesta visualização/)).toBeInTheDocument();
    expect(mockText).not.toHaveBeenCalled();
  });

  it("tries again after a failure and tells what the search does not reach", async () => {
    mockText.mockRejectedValueOnce(new Error("offline"));
    mockText.mockResolvedValueOnce(documentText([[line("Contrato", 1000)]], 52));
    const { user } = await openSearch();
    await user.click(await screen.findByRole("button", { name: "Tentar novamente" }));
    expect(
      await screen.findByText("A pesquisa cobre a primeira página de 52."),
    ).toBeInTheDocument();
    expect(mockText).toHaveBeenCalledTimes(2);
  });

  it("stops loading the text when the viewer closes", async () => {
    mockText.mockReturnValue(new Promise(() => {}));
    const { unmount } = render(
      <DocumentPreviewViewer attachment={attachment()} onClose={onClose} />,
    );
    await waitFor(() => expect(mockText).toHaveBeenCalled());
    const signal = mockText.mock.calls[0][1] as AbortSignal;
    unmount();
    expect(signal.aborted).toBe(true);
  });
});
