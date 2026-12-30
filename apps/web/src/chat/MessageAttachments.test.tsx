import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * RF-32: what a message's attachment offers in each scan state.
 *
 * The rule under test is one sentence: only an approved file gets an action.
 * The gate itself is file-service's and is re-applied to every byte it serves —
 * these tests assert the UI does not *offer* what the server would refuse, which
 * is a separate obligation and the one a user actually sees.
 */

const {
  mockPreview,
  mockContent,
  mockStart,
  mockDocumentManifest,
  mockDocumentPage,
  mockDocumentSheet,
  mockRegenerate,
} = vi.hoisted(() => ({
  mockPreview: vi.fn(),
  mockContent: vi.fn(),
  mockStart: vi.fn(),
  mockDocumentManifest: vi.fn(),
  mockDocumentPage: vi.fn(),
  mockDocumentSheet: vi.fn(),
  mockRegenerate: vi.fn(),
}));

vi.mock("./filesApi", () => ({
  fetchAttachmentPreview: (...args: unknown[]) => mockPreview(...args),
  fetchAttachmentContent: (...args: unknown[]) => mockContent(...args),
  fetchAttachmentStart: (...args: unknown[]) => mockStart(...args),
  fetchDocumentPreviewManifest: (...args: unknown[]) => mockDocumentManifest(...args),
  fetchDocumentPreviewPage: (...args: unknown[]) => mockDocumentPage(...args),
  fetchDocumentPreviewSheet: (...args: unknown[]) => mockDocumentSheet(...args),
  regenerateDocumentPreview: (...args: unknown[]) => mockRegenerate(...args),
}));

import { legacyContainerCase, nativeDocumentCases } from "./attachmentDocumentFixtures";
import AttachmentViewerHost from "./AttachmentViewerHost";
import MessageAttachments from "./MessageAttachments";
import type { ChannelAttachment } from "./chatTypes";
import type { DocumentSheet } from "./documentSheet";

function attachment(overrides: Partial<ChannelAttachment> = {}): ChannelAttachment {
  return {
    id: "att-1",
    filename: "relatorio.pdf",
    contentType: "application/pdf",
    size: 2048,
    status: "pending_scan",
    previewStatus: "pending",
    createdAt: "",
    ...overrides,
  };
}

const downloadButton = () => screen.queryByTestId("chat-message-attachment-download-att-1");

const oneRowSheet: DocumentSheet = {
  columns: ["A", "B"],
  rows: [["1", "2"]],
  truncatedRows: false,
  truncatedColumns: false,
  truncatedCells: false,
  unreadable: false,
  names: [],
  sourceSheets: 0,
};

beforeEach(() => {
  mockPreview.mockReset().mockRejectedValue(new Error("no preview"));
  mockStart.mockReset();
  mockContent.mockReset().mockResolvedValue(new Blob(["bytes"]));
  mockDocumentManifest.mockReset().mockResolvedValue({
    attachmentId: "att-1",
    kind: "pages",
    pageCount: 2,
    labels: ["Página 1", "Página 2"],
  });
  mockDocumentPage.mockReset().mockResolvedValue(new Blob(["jpeg-page"], { type: "image/jpeg" }));
  mockDocumentSheet.mockReset().mockResolvedValue(oneRowSheet);
  mockRegenerate.mockReset().mockResolvedValue(undefined);
});

describe("message attachments — document viewer", () => {
  beforeEach(() => {
    // jsdom has no layout: this is the room the sheet's grid would have.
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(900);
    let objectIndex = 0;
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn(() => `blob:document-${++objectIndex}`),
      revokeObjectURL: vi.fn(),
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it.each([...nativeDocumentCases, legacyContainerCase])(
    "opens canonical $extension in the document viewer",
    async ({ contentType, extension, kind }) => {
      mockDocumentManifest.mockResolvedValue({
        attachmentId: "att-1",
        kind,
        pageCount: 1,
        labels: ["Preview"],
      });
      render(
        <MessageAttachments
          attachments={[
            attachment({
              filename: `costs.${extension}`,
              contentType,
              status: "clean",
              previewStatus: "ready",
            }),
          ]}
        />,
      );
      await userEvent.click(screen.getByRole("button", { name: `Visualizar costs.${extension}` }));
      expect(await screen.findByRole("dialog", { name: `costs.${extension}` })).toBeInTheDocument();
      expect(mockContent).not.toHaveBeenCalled();
    },
  );

  it.each(nativeDocumentCases.filter(({ kind }) => kind === "sheets"))(
    "never assigns a $extension JSON preview to an image",
    async ({ contentType, extension }) => {
      mockDocumentManifest.mockResolvedValue({
        attachmentId: "att-1",
        kind: "sheets",
        pageCount: 1,
        labels: ["Sheet"],
      });
      mockPreview.mockResolvedValue(
        new Blob(['{"rows":[]}'], { type: "application/vnd.nchat.preview-sheet+json" }),
      );
      const { container } = render(
        <MessageAttachments
          attachments={[
            attachment({
              filename: `costs.${extension}`,
              contentType,
              status: "clean",
              previewStatus: "ready",
            }),
          ]}
        />,
      );
      await userEvent.click(screen.getByRole("button", { name: `Visualizar costs.${extension}` }));
      expect(await screen.findByRole("gridcell", { name: "1" })).toBeInTheDocument();
      expect(container.querySelector("img")).toBeNull();
      expect(mockPreview).not.toHaveBeenCalled();
      expect(downloadButton()).toBeInTheDocument();
    },
  );

  it.each(["application/vnd.oasis.opendocument.presentation", "application/vnd.untrusted.export"])(
    "keeps original download without a renderer for %s",
    (contentType) => {
      render(
        <MessageAttachments
          attachments={[attachment({ contentType, status: "clean", previewStatus: "unsupported" })]}
        />,
      );
      expect(downloadButton()).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Visualizar/ })).toBeNull();
      expect(mockPreview).not.toHaveBeenCalled();
    },
  );

  it("opens an approved document preview without downloading and navigates its raster pages", async () => {
    const user = userEvent.setup();
    mockPreview.mockResolvedValue(new Blob(["thumbnail"]));
    render(
      <MessageAttachments
        attachments={[attachment({ status: "clean", previewStatus: "ready" })]}
      />,
    );

    const trigger = await screen.findByRole("button", { name: "Visualizar relatorio.pdf" });
    await user.click(trigger);

    const dialog = await screen.findByRole("dialog", { name: "relatorio.pdf" });
    expect(within(dialog).getByText("Página 1 de 2")).toBeInTheDocument();
    expect(mockDocumentPage).toHaveBeenCalledWith("att-1", 1, expect.any(AbortSignal));
    expect(mockContent).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: "Próxima página" }));
    await waitFor(() =>
      expect(mockDocumentPage).toHaveBeenCalledWith("att-1", 2, expect.any(AbortSignal)),
    );
    expect(within(dialog).getByText("Página 2 de 2")).toBeInTheDocument();
  });

  it("closes with Escape and restores focus to the document preview trigger", async () => {
    const user = userEvent.setup();
    mockPreview.mockResolvedValue(new Blob(["thumbnail"]));
    render(
      <MessageAttachments
        attachments={[attachment({ status: "clean", previewStatus: "ready" })]}
      />,
    );

    const trigger = await screen.findByRole("button", { name: "Visualizar relatorio.pdf" });
    await user.click(trigger);
    await screen.findByRole("dialog", { name: "relatorio.pdf" });
    await user.keyboard("{Escape}");

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
  });

  it("renders a CSV/XLSX preview as a grid, with no pagination and a truncation note when the server sent one", async () => {
    const user = userEvent.setup();
    mockDocumentManifest.mockResolvedValue({
      attachmentId: "att-1",
      kind: "sheets",
      pageCount: 1,
      labels: ["Planilha"],
    });
    mockDocumentSheet.mockResolvedValue({ ...oneRowSheet, truncatedRows: true });
    render(
      <MessageAttachments
        attachments={[
          attachment({
            filename: "planilha.csv",
            contentType: "text/plain",
            status: "clean",
            previewStatus: "ready",
          }),
        ]}
      />,
    );

    const trigger = await screen.findByRole("button", { name: "Visualizar planilha.csv" });
    await user.click(trigger);

    const dialog = await screen.findByRole("dialog", { name: "planilha.csv" });
    await waitFor(() =>
      expect(mockDocumentSheet).toHaveBeenCalledWith("att-1", 1, expect.any(AbortSignal)),
    );
    expect(mockDocumentPage).not.toHaveBeenCalled();

    expect(within(dialog).getByRole("gridcell", { name: "1" })).toBeInTheDocument();
    expect(within(dialog).getByRole("columnheader", { name: "A" })).toBeInTheDocument();
    expect(within(dialog).getByText(/primeira linha/)).toBeInTheDocument();
    expect(
      within(dialog).queryByRole("button", { name: "Página anterior" }),
    ).not.toBeInTheDocument();
    expect(
      within(dialog).queryByRole("button", { name: "Próxima página" }),
    ).not.toBeInTheDocument();
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("message attachments", () => {
  it("renders nothing when the message carries none", () => {
    const { container } = render(<MessageAttachments attachments={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows a file still being scanned without any way to obtain it", () => {
    render(<MessageAttachments attachments={[attachment()]} />);

    expect(screen.getByText("relatorio.pdf")).toBeInTheDocument();
    expect(screen.getByTestId("chat-message-attachment-status-att-1")).toHaveTextContent(
      "Verificando arquivo",
    );
    expect(downloadButton()).not.toBeInTheDocument();
    // Not even a request: an unapproved file's bytes are never asked for.
    expect(mockContent).not.toHaveBeenCalled();
    expect(mockPreview).not.toHaveBeenCalled();
  });

  it("offers a download once the scan approves the file", async () => {
    const user = userEvent.setup();
    // jsdom implements neither, and both are part of the download path.
    const createObjectURL = vi.fn(() => "blob:att-1");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL });

    render(<MessageAttachments attachments={[attachment({ status: "clean" })]} />);

    const button = downloadButton();
    expect(button).toBeInTheDocument();
    await user.click(button as HTMLElement);

    await waitFor(() => expect(mockContent).toHaveBeenCalledWith("att-1"));
    // The object URL does not outlive the click that created it.
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith("blob:att-1"));
    vi.unstubAllGlobals();
  });

  it("preserves the native audio original filename", async () => {
    // Original downloads preserve bytes, native container and filename.
    // MP3 conversion is a separate, explicitly requested derivative.
    const user = userEvent.setup();
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn(() => "blob:att-1"),
      revokeObjectURL: vi.fn(),
    });

    render(
      <MessageAttachments
        attachments={[
          attachment({ filename: "clip.ogg", contentType: "audio/ogg", status: "clean" }),
        ]}
      />,
    );

    await user.click(downloadButton() as HTMLElement);

    await waitFor(() => expect(mockContent).toHaveBeenCalledWith("att-1"));
    const anchor = click.mock.instances[0] as HTMLAnchorElement;
    expect(anchor.download).toBe("clip.ogg");
    vi.unstubAllGlobals();
  });

  it("says a failed download failed, and keeps the row intact for another try", async () => {
    const user = userEvent.setup();
    mockContent.mockRejectedValue(new Error("403"));
    vi.stubGlobal("URL", { ...URL, createObjectURL: vi.fn(), revokeObjectURL: vi.fn() });

    render(<MessageAttachments attachments={[attachment({ status: "clean" })]} />);

    await user.click(downloadButton() as HTMLElement);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Não foi possível baixar o arquivo.",
    );
    // No server text is surfaced, and the row keeps everything it had.
    expect(screen.getByText("relatorio.pdf")).toBeInTheDocument();
    expect(downloadButton()).toBeEnabled();
    vi.unstubAllGlobals();
  });

  it("says a rejected file is blocked and offers nothing", () => {
    render(<MessageAttachments attachments={[attachment({ status: "rejected" })]} />);

    expect(screen.getByTestId("chat-message-attachment-status-att-1")).toHaveTextContent(
      "Bloqueado",
    );
    expect(downloadButton()).not.toBeInTheDocument();
    expect(mockContent).not.toHaveBeenCalled();
    // A blocked file's content is never fetched, preview included — nothing
    // authorized to show and nothing requested.
    expect(mockDocumentPage).not.toHaveBeenCalled();
    expect(screen.queryByTestId("chat-message-attachment-document-att-1")).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("chat-message-attachment-document-loading-att-1"),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Visualizar relatorio.pdf" })).toBeNull();
  });

  it("shows a loading placeholder for a pdf whose preview is still being generated, never an error", () => {
    render(
      <MessageAttachments
        attachments={[attachment({ status: "clean", previewStatus: "pending" })]}
      />,
    );

    expect(
      screen.getByTestId("chat-message-attachment-document-loading-att-1"),
    ).toBeInTheDocument();
    expect(screen.queryByText("Pré-visualização indisponível.")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Visualizar relatorio.pdf" })).toBeNull();
    // Nothing is fetched until the server says the page is ready.
    expect(mockDocumentPage).not.toHaveBeenCalled();
  });

  it("offers retry when a pdf preview failed", () => {
    render(
      <MessageAttachments
        attachments={[attachment({ status: "clean", previewStatus: "failed" })]}
      />,
    );

    expect(screen.getByRole("button", { name: "Tentar novamente" })).toBeInTheDocument();
    expect(mockDocumentPage).not.toHaveBeenCalled();
    // The file itself is still downloadable — only its preview gave up.
    expect(downloadButton()).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Visualizar relatorio.pdf" })).toBeNull();
  });

  it("regenerates an expired preview exactly once while keeping the skeleton", async () => {
    const { rerender } = render(
      <MessageAttachments
        attachments={[attachment({ status: "clean", previewStatus: "expired" })]}
      />,
    );
    await waitFor(() => expect(mockRegenerate).toHaveBeenCalledTimes(1));
    expect(
      screen.getByRole("status", { name: "Carregando pré-visualização…" }),
    ).toBeInTheDocument();
    rerender(
      <MessageAttachments
        attachments={[attachment({ status: "clean", previewStatus: "expired" })]}
      />,
    );
    expect(mockRegenerate).toHaveBeenCalledTimes(1);
  });

  it("shows the pdf's first-page preview, filename, size and both actions once ready", async () => {
    render(
      <MessageAttachments
        attachments={[attachment({ status: "clean", previewStatus: "ready" })]}
      />,
    );

    await waitFor(() =>
      expect(screen.getByTestId("chat-message-attachment-document-att-1")).toBeInTheDocument(),
    );
    expect(screen.getByText("relatorio.pdf")).toBeInTheDocument();
    expect(screen.getByText("KB", { exact: false })).toBeInTheDocument();
    // The large preview image is itself a click target, and the explicit
    // Visualizar action beside Baixar is a second, separately reachable one.
    expect(screen.getAllByRole("button", { name: "Visualizar relatorio.pdf" })).toHaveLength(2);
    expect(downloadButton()).toBeInTheDocument();
  });

  it.each([
    ["documento.docx", "application/zip"],
    ["documento.odt", "application/zip"],
    ["apresentacao.pptx", "application/zip"],
  ])("shows the raster preview generated for %s", async (filename, contentType) => {
    render(
      <MessageAttachments
        attachments={[
          attachment({ filename, contentType, status: "clean", previewStatus: "available" }),
        ]}
      />,
    );

    await waitFor(() =>
      expect(screen.getByTestId("chat-message-attachment-document-att-1")).toBeInTheDocument(),
    );
    expect(mockDocumentPage).toHaveBeenCalledWith("att-1", 1, expect.anything());
    expect(screen.getAllByRole("button", { name: `Visualizar ${filename}` })).toHaveLength(2);
  });

  it("keeps a ready CSV/XLSX attachment on the plain icon row, with no large preview box", async () => {
    render(
      <MessageAttachments
        attachments={[
          attachment({
            filename: "planilha.csv",
            contentType: "text/plain",
            status: "clean",
            previewStatus: "ready",
          }),
        ]}
      />,
    );

    expect(await screen.findByText("planilha.csv")).toBeInTheDocument();
    // A spreadsheet never gets the large first-page card — see
    // AttachmentDocumentPreview's own module comment — only the row's
    // existing icon, name, size and the Visualizar/Baixar actions.
    expect(screen.queryByTestId("chat-message-attachment-document-att-1")).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("chat-message-attachment-document-loading-att-1"),
    ).not.toBeInTheDocument();
    expect(mockDocumentPage).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Visualizar planilha.csv" })).toBeInTheDocument();
    expect(downloadButton()).toBeInTheDocument();
  });

  it("requests a preview only for an approved file that has one", () => {
    // A non-document, non-image type still goes through AttachmentThumbnail's
    // small preview fetch — PDFs get their own large first-page preview,
    // covered separately below. application/zip and text/plain are excluded
    // here on purpose: those are exactly the coarse detected types CSV/XLSX
    // attachments carry (see isDocumentAttachment's own comment), so an MP3
    // stands in for "a type that is genuinely never a document".
    const audio = (overrides: Partial<ChannelAttachment> = {}) =>
      attachment({ filename: "audio.mp3", contentType: "audio/mpeg", ...overrides });
    const { rerender } = render(
      <MessageAttachments attachments={[audio({ previewStatus: "ready" })]} />,
    );
    // pending_scan + ready preview: still nothing, because the scan decides.
    expect(mockPreview).not.toHaveBeenCalled();

    rerender(
      <MessageAttachments attachments={[audio({ status: "clean", previewStatus: "ready" })]} />,
    );
    expect(mockPreview).toHaveBeenCalledWith("att-1", expect.anything());
  });

  it("requests a PDF's first-page preview only once it is approved and ready", () => {
    const { rerender } = render(
      <MessageAttachments attachments={[attachment({ previewStatus: "ready" })]} />,
    );
    // pending_scan + ready preview: still nothing, because the scan decides.
    expect(mockDocumentPage).not.toHaveBeenCalled();

    rerender(
      <MessageAttachments
        attachments={[attachment({ status: "clean", previewStatus: "ready" })]}
      />,
    );
    expect(mockDocumentPage).toHaveBeenCalledWith("att-1", 1, expect.anything());
  });

  it("never plays a video the scan has not cleared", () => {
    render(
      <MessageAttachments
        attachments={[attachment({ id: "att-1", filename: "clipe.mp4", contentType: "video/mp4" })]}
      />,
    );

    expect(screen.queryByTestId("chat-details-file-video")).not.toBeInTheDocument();
    expect(mockContent).not.toHaveBeenCalled();
  });

  it("does not turn a ready video preview into a document viewer", () => {
    render(
      <MessageAttachments
        attachments={[
          attachment({
            filename: "clip.mp4",
            contentType: "video/mp4",
            status: "clean",
            previewStatus: "ready",
          }),
        ]}
      />,
    );
    expect(screen.queryByRole("button", { name: "Visualizar clip.mp4" })).not.toBeInTheDocument();
  });
});

/**
 * The image branch (issue #491): a large preview instead of the 32px
 * thumbnail, a lightbox that opens without downloading, and focus returning
 * to the real trigger button on close — the one piece AttachmentLightbox
 * itself deliberately does not own (see MessageAttachments.tsx's own
 * comment). Per-state and per-format behaviour is AttachmentImagePreview's
 * and AttachmentLightbox's own suites; this only checks the wiring.
 */
describe("message attachments — image preview and lightbox", () => {
  function imageAttachment(overrides: Partial<ChannelAttachment> = {}): ChannelAttachment {
    return {
      id: "img-1",
      filename: "foto.png",
      contentType: "image/png",
      size: 4096,
      status: "clean",
      previewStatus: "ready",
      createdAt: "",
      ...overrides,
    };
  }

  beforeEach(() => {
    mockPreview.mockResolvedValue(new Blob(["preview-bytes"]));
    const createObjectURL = vi.fn(() => "blob:img-1");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows the large preview instead of the 32px thumbnail", async () => {
    render(<MessageAttachments attachments={[imageAttachment()]} />);

    expect(await screen.findByTestId("chat-message-attachment-image-img-1")).toBeInTheDocument();
    expect(screen.queryByTestId("chat-details-file-thumb")).not.toBeInTheDocument();
  });

  it("opens the lightbox on click without downloading, and returns focus to the trigger on close", async () => {
    const user = userEvent.setup();
    render(<MessageAttachments attachments={[imageAttachment()]} />);

    const trigger = await screen.findByRole("button", { name: "Ampliar foto.png" });
    await user.click(trigger);

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toBeInTheDocument();
    // The lightbox fetching the full-resolution original for the enlarged
    // view is expected — what must not happen is the *download* flow, whose
    // own visible signal is the Baixar button's loading state.
    expect(screen.getByTestId("chat-message-attachment-download-img-1")).toHaveTextContent(
      "Baixar",
    );

    await user.keyboard("{Escape}");

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
  });

  it("navigates only openable images in message order across mixed runs and virtualized rows", async () => {
    const user = userEvent.setup();
    const images = [
      imageAttachment({
        id: "webp",
        filename: "first.webp",
        contentType: "image/webp",
        previewStatus: "blocked",
      }),
      attachment({ id: "doc", status: "clean" }),
      imageAttachment({ id: "pending", status: "pending_scan" }),
      imageAttachment({ id: "blocked", status: "rejected" }),
      imageAttachment({ id: "svg", contentType: "image/svg+xml" }),
      imageAttachment({ id: "waiting", previewStatus: "pending" }),
      imageAttachment(),
      imageAttachment({ id: "last", filename: "last.png" }),
    ];
    const { rerender } = render(
      <AttachmentViewerHost>
        <MessageAttachments attachments={images} />
        <MessageAttachments
          attachments={[imageAttachment({ id: "other", filename: "other.png" })]}
        />
      </AttachmentViewerHost>,
    );
    await user.click(await screen.findByRole("button", { name: "Ampliar foto.png" }));
    rerender(<AttachmentViewerHost>{null}</AttachmentViewerHost>);
    const dialog = screen.getByRole("dialog");
    const viewer = within(dialog);
    expect(viewer.getByRole("status")).toHaveTextContent("2 de 3");
    await user.keyboard("{Control>}{ArrowRight}{/Control}");
    fireEvent.keyDown(dialog, { key: "ArrowLeft", repeat: true });
    expect(dialog).toHaveAccessibleName("foto.png");
    await user.click(viewer.getByRole("button", { name: "Detalhes do arquivo" }));
    await user.keyboard("{ArrowLeft}{Escape}");
    expect(dialog).toHaveAccessibleName("foto.png");
    await user.keyboard("{ArrowLeft}{ArrowLeft}");
    expect(viewer.getByRole("status")).toHaveTextContent("1 de 3");
    expect(viewer.getByRole("button", { name: "Imagem anterior" })).toBeDisabled();
    expect(await viewer.findByRole("img", { name: "first.webp" })).toBeVisible();
    await user.click(viewer.getByRole("button", { name: "Próxima imagem" }));
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(viewer.getByRole("status")).toHaveTextContent("3 de 3");
    expect(viewer.getByRole("button", { name: "Próxima imagem" })).toBeDisabled();
    expect(viewer.getByRole("button", { name: "Baixar last.png" })).toBeEnabled();
    expect(await viewer.findByRole("img", { name: "last.png" })).toBeVisible();
    expect(mockContent.mock.calls.map(([id]) => id)).toEqual(["img-1", "webp", "img-1", "last"]);
  });

  it("discards a pending image when navigating and never reuses pixels after a denial", async () => {
    const user = userEvent.setup();
    mockContent
      .mockResolvedValueOnce(new Blob())
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockRejectedValueOnce(new Error("denied"));
    render(
      <MessageAttachments
        attachments={[
          imageAttachment(),
          imageAttachment({ id: "slow", filename: "slow.png" }),
          imageAttachment({ id: "denied", filename: "denied.png" }),
        ]}
      />,
    );
    const trigger = await screen.findByRole("button", { name: "Ampliar foto.png" });
    await user.click(trigger);
    const viewer = within(screen.getByRole("dialog"));
    await user.keyboard("{ArrowRight}");
    expect(viewer.getByRole("progressbar")).toBeVisible();
    expect(viewer.queryByRole("img")).toBeNull();
    const signal = mockContent.mock.calls[1][1];
    await user.keyboard("{ArrowRight}");
    expect(signal.aborted).toBe(true);
    expect(await viewer.findByRole("alert")).toHaveTextContent(
      "Não foi possível carregar a imagem.",
    );
    expect(viewer.queryByRole("img")).toBeNull();
    await user.click(viewer.getByRole("button", { name: "Imagem anterior" }));
    expect(await viewer.findByRole("img", { name: "slow.png" })).toBeVisible();
    await user.keyboard("{Escape}");
    expect(trigger).toHaveFocus();
  });

  it("reaches collapsed images without transferring a download failure to the next file", async () => {
    const attachments = Array.from({ length: 5 }, (_, i) =>
      imageAttachment({ id: String(i), filename: `photo-${i}.png` }),
    );
    render(<MessageAttachments attachments={attachments} />);
    await userEvent.click(await screen.findByRole("button", { name: "Ampliar photo-3.png" }));
    const viewer = within(screen.getByRole("dialog"));
    expect(viewer.getByRole("status")).toHaveTextContent("4 de 5");
    mockContent.mockRejectedValueOnce(new Error("denied"));
    await userEvent.click(viewer.getByRole("button", { name: "Baixar photo-3.png" }));
    expect(await viewer.findByRole("alert")).toHaveTextContent("Não foi possível baixar");
    await userEvent.click(viewer.getByRole("button", { name: "Próxima imagem" }));
    expect(await viewer.findByRole("img", { name: "photo-4.png" })).toBeVisible();
    expect(viewer.queryByRole("alert")).toBeNull();
    expect(viewer.getByRole("button", { name: "Baixar photo-4.png" })).toBeEnabled();
  });

  it("keeps a single eligible image free from gallery controls", async () => {
    render(
      <MessageAttachments
        attachments={[
          imageAttachment(),
          imageAttachment({ id: "expired", previewStatus: "expired" }),
        ]}
      />,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Ampliar foto.png" }));
    expect(screen.queryByRole("group", { name: "Imagens da mensagem" })).toBeNull();
  });

  it("wires a GIF attachment through to the animated inline preview", async () => {
    render(
      <MessageAttachments
        attachments={[
          imageAttachment({ id: "gif-1", filename: "reacao.gif", contentType: "image/gif" }),
        ]}
      />,
    );

    await screen.findByTestId("chat-message-attachment-image-gif-1");
    expect(mockContent).toHaveBeenCalledWith("gif-1", expect.any(AbortSignal));
    expect(mockPreview).not.toHaveBeenCalled();
  });

  it("leaves a WebP as a shell in the timeline — it has no derived preview, and the card is not worth an original", async () => {
    render(
      <MessageAttachments
        attachments={[
          imageAttachment({
            id: "webp-1",
            filename: "banner.webp",
            contentType: "image/webp",
            // The case that used to reach for the original: no derived preview
            // exists for this file at all.
            previewStatus: "unsupported",
          }),
        ]}
      />,
    );

    // The row itself still renders, with its name, size and Baixar action;
    // issue #675 only removes the original download behind the picture.
    await screen.findByTestId("chat-message-attachment-webp-1");
    expect(screen.queryByTestId("chat-message-attachment-image-webp-1")).not.toBeInTheDocument();
    expect(mockContent).not.toHaveBeenCalled();
  });

  it("groups contiguous images, keeps mixed document order and expands the +N remainder", async () => {
    const images = Array.from({ length: 5 }, (_, index) =>
      imageAttachment({ id: `img-${index + 1}`, filename: `${index + 1}.png` }),
    );
    render(
      <MessageAttachments
        attachments={[...images, attachment({ id: "doc-1", filename: "fim.pdf" })]}
      />,
    );

    const grid = screen.getByTestId("chat-message-image-grid");
    expect(grid).toHaveAttribute("data-count", "5");
    for (let index = 1; index <= 4; index += 1) {
      const card = screen.getByTestId(`chat-message-attachment-img-${index}`);
      expect(card.querySelector(".chat-msg-area__attachment-row")).not.toBeNull();
      expect(within(card).getByText(`${index}.png`)).toBeInTheDocument();
      expect(within(card).getByText("Verificado")).toBeInTheDocument();
      expect(within(card).getByRole("button", { name: `Baixar ${index}.png` })).toBeInTheDocument();
    }
    expect(screen.queryByTestId("chat-message-attachment-img-5")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Mostrar mais 1 imagem" }));
    expect(screen.getByTestId("chat-message-attachment-img-5")).toBeInTheDocument();
    expect(
      screen.getByTestId("chat-message-attachment-doc-1").compareDocumentPosition(grid) &
        Node.DOCUMENT_POSITION_PRECEDING,
    ).toBeTruthy();
  });

  it("respects prefers-reduced-motion end to end: a GIF shows the static preview, not the animated original", async () => {
    mockPreview.mockResolvedValue(new Blob(["preview-bytes"]));
    window.matchMedia = ((query: string) =>
      ({
        matches: query.includes("reduce"),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList) as typeof window.matchMedia;

    render(
      <MessageAttachments
        attachments={[
          imageAttachment({ id: "gif-2", filename: "reacao.gif", contentType: "image/gif" }),
        ]}
      />,
    );

    await screen.findByTestId("chat-message-attachment-image-gif-2");
    expect(mockPreview).toHaveBeenCalledWith("gif-2", expect.any(AbortSignal));
    expect(mockContent).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Reproduzir animação" })).toBeInTheDocument();

    // @ts-expect-error -- restore jsdom's absence of matchMedia for other tests.
    delete window.matchMedia;
  });
});

/**
 * Issue #740: a voice message can be saved from its own player.
 *
 * The bubble is unchanged otherwise — no filename, no size, no second action —
 * and the download is the same authenticated content route every other
 * attachment's Baixar uses, so nothing here is a new way to obtain bytes.
 */
describe("message attachments — voice message download", () => {
  const voice = (overrides: Partial<ChannelAttachment> = {}): ChannelAttachment =>
    attachment({
      id: "voice-1",
      filename: "voice-message.webm",
      contentType: "video/webm",
      size: 8192,
      status: "clean",
      previewStatus: "unsupported",
      createdAt: "2026-07-15T12:04:00.000Z",
      audioKind: "voice",
      durationMs: 42_000,
      ...overrides,
    });

  const clickSpy = () =>
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

  beforeEach(() => {
    let objectIndex = 0;
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn(() => `blob:voice-${++objectIndex}`),
      revokeObjectURL: vi.fn(),
    });
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("offers the download inside the player, with no filename row beside it", () => {
    render(<MessageAttachments attachments={[voice()]} />);

    expect(screen.getByRole("button", { name: "Baixar mensagem de voz" })).toBeInTheDocument();
    // The ordinary row action is not what a voice message gets.
    expect(
      screen.queryByTestId("chat-message-attachment-download-voice-1"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("voice-message.webm")).not.toBeInTheDocument();
  });

  it("renders a timeline of recordings without requesting a single byte", () => {
    render(
      <MessageAttachments
        attachments={[voice(), voice({ id: "voice-2" }), voice({ id: "voice-3" })]}
      />,
    );

    expect(screen.getAllByRole("button", { name: "Baixar mensagem de voz" })).toHaveLength(3);
    expect(mockContent).not.toHaveBeenCalled();
    expect(mockPreview).not.toHaveBeenCalled();
  });

  it("fetches only the clicked recording, and saves it under a readable name", async () => {
    const user = userEvent.setup();
    const click = clickSpy();
    render(<MessageAttachments attachments={[voice(), voice({ id: "voice-2" })]} />);

    await user.click(screen.getAllByRole("button", { name: "Baixar mensagem de voz" })[1]);

    await waitFor(() => expect(mockContent).toHaveBeenCalledTimes(1));
    expect(mockContent).toHaveBeenCalledWith("voice-2");
    const anchor = click.mock.instances[0] as HTMLAnchorElement;
    // Saving the original preserves the recorded container and extension.
    expect(anchor.download).toBe("voice-message.webm");
  });

  it("does not start playback, and keeps the recording playable afterwards", async () => {
    const user = userEvent.setup();
    clickSpy();
    render(<MessageAttachments attachments={[voice()]} />);

    await user.click(screen.getByRole("button", { name: "Baixar mensagem de voz" }));
    await waitFor(() => expect(mockContent).toHaveBeenCalledTimes(1));

    // Downloading armed no player: there is still nothing loaded to play.
    expect(screen.queryByTestId("chat-audio-voice-1-audio-el")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("chat-audio-voice-1-playpause"));
    await waitFor(() => expect(mockContent).toHaveBeenCalledTimes(2));
  });

  it("says a download failed without taking the player away", async () => {
    const user = userEvent.setup();
    mockContent.mockRejectedValue(new Error("403"));
    render(<MessageAttachments attachments={[voice()]} />);

    await user.click(screen.getByRole("button", { name: "Baixar mensagem de voz" }));

    expect(await screen.findByTestId("chat-audio-voice-1-download-error")).toHaveTextContent(
      "Não foi possível baixar o áudio.",
    );
    expect(screen.getByTestId("chat-audio-voice-1-player")).toBeInTheDocument();
    expect(screen.getByTestId("chat-audio-voice-1-rate")).toHaveTextContent("1x");
  });

  it("offers nothing at all for a recording the scan has not approved", () => {
    render(<MessageAttachments attachments={[voice({ status: "pending_scan" })]} />);

    expect(
      screen.queryByRole("button", { name: "Baixar mensagem de voz" }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("chat-details-audio-pending")).toBeInTheDocument();
  });

  it("offers nothing at all for a rejected recording", () => {
    render(<MessageAttachments attachments={[voice({ status: "rejected" })]} />);

    expect(
      screen.queryByRole("button", { name: "Baixar mensagem de voz" }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("chat-message-attachment-status-voice-1")).toHaveTextContent(
      "Bloqueado pela verificação de segurança",
    );
  });
});

describe("message attachments — format-aware cards and unified viewer opening (issue #1201)", () => {
  beforeEach(() => {
    let objectIndex = 0;
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn(() => `blob:att-1201-${++objectIndex}`),
      revokeObjectURL: vi.fn(),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders a format badge and opens a clean WebP on demand in AttachmentLightbox without inline fetch", async () => {
    const user = userEvent.setup();
    render(
      <MessageAttachments
        attachments={[
          attachment({
            id: "webp-1",
            filename: "capa.webp",
            contentType: "image/webp",
            size: 4096,
            status: "clean",
            previewStatus: "blocked",
          }),
        ]}
      />,
    );

    const card = screen.getByTestId("chat-message-attachment-webp-1");
    expect(within(card).getByText("WEBP")).toBeInTheDocument();
    expect(mockContent).not.toHaveBeenCalled();

    await user.click(within(card).getByRole("button", { name: "Visualizar capa.webp" }));
    const dialog = await screen.findByRole("dialog", { name: "capa.webp" });
    await waitFor(() =>
      expect(mockContent).toHaveBeenCalledWith("webp-1", expect.any(AbortSignal)),
    );
    expect(dialog.querySelector("img")).toBeInTheDocument();
  });

  it("shows a coherent preparing notice for pending spreadsheets without a cover skeleton", () => {
    render(
      <MessageAttachments
        attachments={[
          attachment({
            id: "sheet-1",
            filename: "metas.xlsx",
            contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            status: "clean",
            previewStatus: "pending",
          }),
        ]}
      />,
    );

    const card = screen.getByTestId("chat-message-attachment-sheet-1");
    expect(within(card).getByText("XLSX")).toBeInTheDocument();
    expect(within(card).getByText("Preparando visualização…")).toBeInTheDocument();
    expect(
      screen.queryByTestId("chat-message-attachment-document-loading-sheet-1"),
    ).not.toBeInTheDocument();
  });

  it("opens unsupported clean attachments in the unified fallback viewer via Detalhes", async () => {
    const user = userEvent.setup();
    render(
      <MessageAttachments
        attachments={[
          attachment({
            id: "eml-1",
            filename: "convite.eml",
            contentType: "message/rfc822",
            status: "clean",
            previewStatus: "blocked",
          }),
        ]}
      />,
    );

    const card = screen.getByTestId("chat-message-attachment-eml-1");
    expect(within(card).getByText("EML")).toBeInTheDocument();
    expect(within(card).getByText("Sem pré-visualização inline")).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: /Visualizar/ })).toBeNull();

    await user.click(within(card).getByRole("button", { name: "Detalhes de convite.eml" }));
    const dialog = await screen.findByRole("dialog", { name: "convite.eml" });
    expect(
      within(dialog).getByText("Não é possível visualizar este formato no NChat."),
    ).toBeInTheDocument();
    expect(mockContent).not.toHaveBeenCalled();
  });

  it("opens text in the viewer, read from the original", async () => {
    const user = userEvent.setup();
    mockStart.mockResolvedValue(new TextEncoder().encode('{"porta": 8080}').buffer);
    render(
      <MessageAttachments
        attachments={[
          attachment({
            id: "json-1",
            filename: "config.json",
            contentType: "application/json",
            status: "clean",
            previewStatus: "blocked",
          }),
        ]}
      />,
    );

    const card = screen.getByTestId("chat-message-attachment-json-1");
    expect(within(card).queryByText("Sem pré-visualização inline")).toBeNull();
    expect(within(card).queryByRole("button", { name: /Detalhes/ })).toBeNull();
    expect(mockStart).not.toHaveBeenCalled();

    await user.click(within(card).getByRole("button", { name: "Visualizar config.json" }));
    const dialog = await screen.findByRole("dialog", { name: "config.json" });
    expect(await within(dialog).findByText('{"porta": 8080}')).toBeInTheDocument();
  });

  it("hides Detalhes and download actions when an unsupported file is pending scan or rejected", () => {
    const { rerender } = render(
      <MessageAttachments
        attachments={[
          attachment({
            id: "json-2",
            filename: "config.json",
            contentType: "application/json",
            status: "pending_scan",
            previewStatus: "pending",
          }),
        ]}
      />,
    );
    expect(screen.queryByRole("button", { name: /Detalhes/ })).toBeNull();
    expect(screen.queryByTestId("chat-message-attachment-download-json-2")).toBeNull();

    rerender(
      <MessageAttachments
        attachments={[
          attachment({
            id: "json-2",
            filename: "config.json",
            contentType: "application/json",
            status: "rejected",
            previewStatus: "blocked",
          }),
        ]}
      />,
    );
    expect(screen.queryByRole("button", { name: /Detalhes/ })).toBeNull();
    expect(screen.queryByTestId("chat-message-attachment-download-json-2")).toBeNull();
    expect(mockContent).not.toHaveBeenCalled();
  });
});
