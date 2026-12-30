import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockStart } = vi.hoisted(() => ({ mockStart: vi.fn() }));
vi.mock("./filesApi", () => ({
  fetchAttachmentStart: (...args: unknown[]) => mockStart(...args),
}));

import AttachmentTextViewer from "./AttachmentTextViewer";
import { MAX_TEXT_BYTES } from "./attachmentText";
import type { ChannelAttachment } from "./chatTypes";

type Notify = (entries: { target: Element; isIntersecting: boolean }[]) => void;
let notifyNear: Notify = () => {};
const disconnect = vi.fn();
const scrollIntoView = vi.fn();
const nativeScrollIntoView = Element.prototype.scrollIntoView;

beforeEach(() => {
  mockStart.mockReset();
  disconnect.mockReset();
  scrollIntoView.mockReset();
  Element.prototype.scrollIntoView = scrollIntoView;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: Notify) {
        notifyNear = callback;
      }
      observe() {}
      disconnect = disconnect;
    },
  );
});

afterEach(() => {
  Element.prototype.scrollIntoView = nativeScrollIntoView;
  vi.unstubAllGlobals();
});

function serve(content: string | Uint8Array) {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  mockStart.mockResolvedValue(bytes.slice().buffer);
  return bytes.byteLength;
}

async function open(content: string | Uint8Array, over: Partial<ChannelAttachment> = {}) {
  const size = serve(content);
  const onClose = vi.fn();
  render(
    <AttachmentTextViewer
      attachment={{
        id: "text-1",
        filename: "servidor.txt",
        contentType: "text/plain",
        size,
        status: "clean",
        previewStatus: "blocked",
        createdAt: "",
        ...over,
      }}
      onClose={onClose}
    />,
  );
  await waitFor(() => expect(screen.queryByRole("progressbar")).toBeNull());
  return { user: userEvent.setup(), onClose };
}

const lines = () => screen.getByRole("region", { name: "Conteúdo do arquivo" });
const row = (text: string) => within(lines()).getByText(text);
const current = () => lines().querySelector("mark[aria-current]");

describe("AttachmentTextViewer", () => {
  it("asks only for the start of the file and shows it line by line", async () => {
    await open("primeira\n\nterceira");
    expect(mockStart).toHaveBeenCalledWith("text-1", MAX_TEXT_BYTES, expect.any(AbortSignal));
    expect(row("primeira")).toHaveAttribute("data-line", "1");
    expect(row("terceira")).toHaveAttribute("data-line", "3");
    expect(screen.getByText("3 linhas")).toBeInTheDocument();
    expect(screen.queryByText(/Baixe o arquivo para ver o restante/)).toBeNull();
  });

  it("shows markup as the characters it is made of", async () => {
    const hostile = `<img src=x onerror="alert(1)"><script>alert(2)</script><a href="javascript:x">`;
    await open(hostile, { contentType: "text/html" });
    expect(row(hostile)).toBeInTheDocument();
    expect(lines().querySelector("img, script, a")).toBeNull();
  });

  it("says where the text stops when the file is larger than what was read", async () => {
    await open("um\ndois\ntrê", { size: MAX_TEXT_BYTES * 3 });
    expect(
      screen.getByText("Mostrando as 2 primeiras linhas. Baixe o arquivo para ver o restante."),
    ).toBeInTheDocument();
    expect(within(lines()).queryByText("trê")).toBeNull();
  });

  it("offers another try when the file does not load", async () => {
    mockStart.mockRejectedValueOnce(new Error("offline"));
    const size = 5;
    const view = render(
      <AttachmentTextViewer
        attachment={{
          id: "text-1",
          filename: "a.txt",
          contentType: "text/plain",
          size,
          status: "clean",
          previewStatus: "blocked",
          createdAt: "",
        }}
        onClose={() => {}}
      />,
    );
    expect(await screen.findByText("Não foi possível carregar o arquivo.")).toBeInTheDocument();
    serve("agora");
    await userEvent.setup().click(screen.getByRole("button", { name: "Tentar novamente" }));
    expect(await screen.findByText("agora")).toBeInTheDocument();
    view.unmount();
  });

  it("does not offer another try for what is not text", async () => {
    await open(Uint8Array.from([0xff, 0xfe, 0x61, 0x00]));
    expect(screen.getByRole("alert")).toHaveTextContent(/não pôde ser lido como texto/);
    expect(screen.queryByRole("button", { name: "Tentar novamente" })).toBeNull();
  });

  it.each([
    ["Este arquivo está vazio.", 3],
    ["O começo deste arquivo não tem texto. Baixe o arquivo para ver o restante.", 9_000],
  ])("says %s", async (message, size) => {
    await open(" \n ", { size });
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Conteúdo do arquivo" })).toBeNull();
  });

  it("drops the answer of a viewer that was closed", async () => {
    let answer: (content: ArrayBuffer) => void = () => {};
    mockStart.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { unmount } = render(
      <AttachmentTextViewer
        attachment={{
          id: "text-1",
          filename: "a.txt",
          contentType: "text/plain",
          size: 1,
          status: "clean",
          previewStatus: "blocked",
          createdAt: "",
        }}
        onClose={() => {}}
      />,
    );
    unmount();
    expect(mockStart.mock.calls[0][2].aborted).toBe(true);
    await act(async () => answer(new ArrayBuffer(1)));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("how the text is shown", () => {
  it("wraps and numbers the lines until told otherwise, keeping the place", async () => {
    const { user } = await open("um\ndois");
    // jsdom has no layout: this row is the only one below the top.
    vi.spyOn(row("dois"), "getBoundingClientRect").mockReturnValue({ bottom: 10 } as DOMRect);
    vi.spyOn(lines().children[0], "getBoundingClientRect").mockReturnValue({
      bottom: 10,
    } as DOMRect);
    const wrap = screen.getByRole("button", { name: "Quebrar linhas longas" });
    const numbers = screen.getByRole("button", { name: "Numerar as linhas" });
    expect(wrap).toHaveAttribute("aria-pressed", "true");
    expect(lines()).toHaveClass("text-lines--wrap", "text-lines--numbers");

    await user.click(wrap);
    expect(wrap).toHaveAttribute("aria-pressed", "false");
    expect(lines()).not.toHaveClass("text-lines--wrap");
    expect(scrollIntoView.mock.contexts).toEqual([row("dois")]);

    await user.click(numbers);
    expect(numbers).toHaveAttribute("aria-pressed", "false");
    expect(lines()).not.toHaveClass("text-lines--numbers");
  });

  it("zooms the text", async () => {
    const { user } = await open("um");
    await user.click(screen.getByRole("button", { name: "Aumentar zoom" }));
    expect(lines().style.getPropertyValue("--text-zoom")).toBe("1.25");
    expect(screen.getByText("125%")).toBeInTheDocument();
  });

  it("goes to the last line, and not to where it was expected to be", async () => {
    await open("um\ndois");
    fireEvent.keyDown(lines(), { key: "End" });
    expect(scrollIntoView.mock.contexts).toEqual([row("dois")]);
  });

  it("selects the file, and not the page, with select all", async () => {
    await open("um\ndois");
    lines().focus();
    fireEvent.keyDown(lines(), { key: "a", ctrlKey: true });
    const selection = window.getSelection()!;
    expect(selection.anchorNode).toBe(lines());
    expect(selection.toString()).toContain("dois");
    selection.removeAllRanges();
    fireEvent.keyDown(lines(), { key: "a" });
    expect(selection.rangeCount).toBe(0);
  });
});

describe("search", () => {
  const LOG = "Erro ao abrir\nok\nERRO: erro de conexão";

  async function search(query: string, content = LOG, over: Partial<ChannelAttachment> = {}) {
    const { user, onClose } = await open(content, over);
    await user.keyboard("{Control>}f{/Control}");
    await user.type(screen.getByRole("textbox", { name: "Pesquisar no documento" }), query);
    return { user, onClose };
  }

  it("marks the result being read and says its line", async () => {
    const { user } = await search("erro");
    const count = screen.getByText(/de 3/);
    expect(count).toHaveTextContent("1 de 3, linha 1");
    expect(current()).toHaveTextContent("Erro");

    await user.keyboard("{Enter}{Enter}");
    expect(count).toHaveTextContent("3 de 3, linha 3");
    expect(current()?.previousSibling?.textContent).toBe(": ");
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(current());

    await user.keyboard("{Enter}");
    expect(count).toHaveTextContent("1 de 3, linha 1");
  });

  it("closes the search before the viewer, and leaves no mark behind", async () => {
    const { user, onClose } = await search("conexao");
    expect(current()).toHaveTextContent("conexão");
    await user.keyboard("{Escape}");
    expect(lines().querySelector("mark")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("marks the results of the blocks near the screen, and only those", async () => {
    await search("linha", "linha\n".repeat(300));
    const [first, second, third] = lines().children;
    expect(first.querySelectorAll("mark")).toHaveLength(100);
    expect(second.querySelector("mark")).toBeNull();

    act(() => notifyNear([{ target: second, isIntersecting: true }]));
    expect(second.querySelectorAll("mark")).toHaveLength(100);
    expect(third.querySelector("mark")).toBeNull();

    act(() => notifyNear([{ target: second, isIntersecting: false }]));
    expect(second.querySelector("mark")).toBeNull();
  });

  it("says that it did not look further when it finds nothing in part of a file", async () => {
    const { user } = await search("ausente", "um\ndois\n", { size: 9_000_000 });
    expect(screen.getByText("Nenhum resultado")).toBeInTheDocument();
    const note = "A pesquisa vai só até a última linha mostrada.";
    expect(screen.getByText(note)).toBeInTheDocument();
    await user.clear(screen.getByRole("textbox", { name: "Pesquisar no documento" }));
    expect(screen.queryByText(note)).toBeNull();
    expect(disconnect).toHaveBeenCalled();
  });
});
