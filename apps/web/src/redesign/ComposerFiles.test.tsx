/** The files of the message being written, in the redesign (issue #1385). */

import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AttachmentUploadItem, AttachmentUploadState } from "../chat/useAttachmentUpload";
import { ComposerFiles } from "./ComposerFiles";
import { LocalImagePreview } from "./LocalImagePreview";

const drawImage = vi.fn();
const decode = vi.fn();

const bitmap = (width = 320, height = 180) => ({ width, height, close: vi.fn() });

beforeEach(() => {
  drawImage.mockReset();
  decode.mockReset().mockImplementation(() => Promise.resolve(bitmap()));
  vi.stubGlobal("createImageBitmap", decode);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage,
  } as unknown as CanvasRenderingContext2D & ImageBitmapRenderingContext & WebGL2RenderingContext);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const file = (name: string, type: string) => new File(["x"], name, { type });

function item(over: Partial<AttachmentUploadItem> = {}): AttachmentUploadItem {
  return {
    localId: over.localId ?? "1",
    file: file("quadro.pdf", "application/pdf"),
    status: "success",
    progress: null,
    error: null,
    attachment: null,
    ...over,
  };
}

function uploadState(over: Partial<AttachmentUploadState> = {}): AttachmentUploadState {
  return {
    items: [],
    status: "idle",
    aggregateProgress: null,
    notice: null,
    remove: vi.fn(),
    retry: vi.fn(),
    ...over,
  } as AttachmentUploadState;
}

describe("LocalImagePreview", () => {
  it.each(["image/png", "image/jpeg", "image/gif", "image/webp"])(
    "draws a %s small, and lets the decoded picture go",
    async (type) => {
      const picture = bitmap();
      decode.mockResolvedValue(picture);
      const chosen = file("foto", type);
      render(<LocalImagePreview file={chosen} />);
      const canvas = await screen.findByTestId<HTMLCanvasElement>("composer-file-image");
      await waitFor(() => expect(canvas).not.toHaveAttribute("hidden"));
      expect(decode).toHaveBeenCalledWith(chosen, expect.objectContaining({ resizeWidth: 320 }));
      expect(drawImage).toHaveBeenCalledWith(picture, 0, 0);
      expect(picture.close).toHaveBeenCalled();
    },
  );

  it("keeps a very tall picture's top instead of all of it", async () => {
    decode.mockResolvedValue(bitmap(320, 32_000));
    render(<LocalImagePreview file={file("rolo.png", "image/png")} />);
    const canvas = screen.getByTestId<HTMLCanvasElement>("composer-file-image");
    await waitFor(() => expect(canvas).not.toHaveAttribute("hidden"));
    expect(canvas.height).toBe(320);
  });

  it.each(["image/svg+xml", "text/html", "application/pdf", ""])(
    "never decodes %j: it shows the icon of its type",
    (type) => {
      const { container } = render(<LocalImagePreview file={file("a", type)} />);
      expect(decode).not.toHaveBeenCalled();
      expect(screen.queryByTestId("composer-file-image")).toBeNull();
      expect(container.querySelector(".composer-file__icon")).not.toBeNull();
    },
  );

  it("keeps the icon when the bytes are not the picture they claim to be", async () => {
    decode.mockRejectedValue(new Error("not an image"));
    const { container } = render(<LocalImagePreview file={file("a.png", "image/png")} />);
    await waitFor(() => expect(decode).toHaveBeenCalled());
    await act(async () => {});
    expect(container.querySelector(".composer-file__icon")).not.toBeNull();
    expect(screen.getByTestId("composer-file-image")).toHaveAttribute("hidden");
  });

  it("decodes one at a time, and not at all what already left", async () => {
    let finish: (picture: unknown) => void = () => undefined;
    decode.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const first = render(<LocalImagePreview file={file("1.png", "image/png")} />);
    const second = render(<LocalImagePreview file={file("2.png", "image/png")} />);
    render(<LocalImagePreview file={file("3.png", "image/png")} />);
    await waitFor(() => expect(decode).toHaveBeenCalledTimes(1));
    first.unmount();
    second.unmount();
    const late = bitmap();
    await act(async () => finish(late));
    await waitFor(() => expect(decode).toHaveBeenCalledTimes(2));
    expect(decode.mock.calls[1][0].name).toBe("3.png");
    // Decoded for nobody: released all the same.
    expect(late.close).toHaveBeenCalled();
  });
});

describe("ComposerFiles", () => {
  it("draws nothing with nothing to say", () => {
    const { container } = render(<ComposerFiles upload={uploadState()} dragActive={false} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("invites the drop, and states why a file was refused", () => {
    render(<ComposerFiles upload={uploadState({ notice: "Muito grande." })} dragActive />);
    expect(screen.getByText("Solte os arquivos aqui.")).toBeInTheDocument();
    expect(screen.getByText("Muito grande.")).toBeInTheDocument();
  });

  it("says in words what each file is doing, and sums it up", async () => {
    const upload = uploadState({
      status: "failed",
      aggregateProgress: { loaded: 64, total: 100 },
      items: [
        item({ localId: "1" }),
        item({ localId: "2" }),
        item({ localId: "3", status: "queued" }),
        item({
          localId: "4",
          file: file("video.mp4", "video/mp4"),
          status: "uploading",
          progress: { loaded: 64, total: 100 },
        }),
        item({
          localId: "5",
          file: file("nota.txt", "text/plain"),
          status: "failed",
          error: "O envio falhou.",
        }),
      ],
    });
    render(<ComposerFiles upload={upload} dragActive={false} />);
    const panel = screen.getByRole("alert");
    expect(panel).toHaveTextContent("5 arquivos anexados");
    expect(panel).toHaveTextContent("2 prontos, 1 enviando, 1 na fila, 1 com erro");
    expect(panel).toHaveTextContent("64% no total");
    expect(screen.getByText("Enviando arquivo… 64%")).toBeInTheDocument();
    expect(screen.getByLabelText("Progresso do envio de video.mp4")).toHaveValue(64);
    const failed = screen.getByText("nota.txt").closest("li")!;
    expect(within(failed).getByText("O envio falhou.")).toBeInTheDocument();
    await userEvent.click(within(failed).getByRole("button", { name: "Tentar novamente" }));
    expect(upload.retry).toHaveBeenCalledWith("5");
    await userEvent.click(within(failed).getByRole("button", { name: "Remover anexo nota.txt" }));
    expect(upload.remove).toHaveBeenCalledWith("5");
  });

  it("needs no file name in the labels of the only file", () => {
    render(
      <ComposerFiles
        upload={uploadState({
          items: [item({ status: "uploading", progress: { loaded: 1, total: 4 } })],
          aggregateProgress: { loaded: 1, total: 4 },
        })}
        dragActive={false}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("1 arquivo anexado1 enviando");
    expect(screen.getByRole("status")).not.toHaveTextContent("no total");
    expect(screen.getByLabelText("Progresso do envio")).toHaveValue(1);
    expect(screen.getByRole("button", { name: "Remover anexo" })).toBeInTheDocument();
  });

  it("offers another file only while one fits", async () => {
    const onAdd = vi.fn();
    const upload = uploadState({ items: [item()] });
    const view = render(<ComposerFiles upload={upload} dragActive={false} onAdd={onAdd} />);
    await userEvent.click(screen.getByRole("button", { name: "Adicionar" }));
    expect(onAdd).toHaveBeenCalledOnce();
    view.rerender(<ComposerFiles upload={upload} dragActive={false} />);
    expect(screen.queryByRole("button", { name: "Adicionar" })).toBeNull();
  });
});
