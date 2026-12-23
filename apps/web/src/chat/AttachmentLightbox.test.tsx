/**
 * AttachmentLightbox tests (issues #491 and #1200).
 *
 * Focuses on image/GIF resolution, reduced-motion playback, safe download,
 * contextual header rendering, and dismissal/focus semantics.
 */

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import AttachmentLightbox from "./AttachmentLightbox";
import type { ChannelAttachment } from "./chatTypes";

const mockPreview = vi.hoisted(() => vi.fn());
const mockContent = vi.hoisted(() => vi.fn());
vi.mock("./filesApi", () => ({
  fetchAttachmentPreview: mockPreview,
  fetchAttachmentContent: (...args: unknown[]) => mockContent(...args),
}));

const createObjectURL = vi.fn();
const revokeObjectURL = vi.fn();
const onClose = vi.fn();

/**
 * The bytes the card hands over (issue #675): the viewer mints its own object
 * URL from them rather than borrowing one the card is about to revoke, so these
 * stand in for what each test used to pass as an `inlineUrl` string. The
 * createObjectURL stub below maps each back to that same address, which keeps
 * every assertion about what is on screen unchanged.
 */
const inlineBlobs = {
  "blob:preview-1": new Blob(["preview-1"]),
  "blob:static-preview": new Blob(["static-preview"]),
  "blob:webp-original": new Blob(["webp-original"]),
  "blob:already-animated": new Blob(["already-animated"]),
};

function attachment(overrides: Partial<ChannelAttachment> = {}): ChannelAttachment {
  return {
    id: "img-1",
    filename: "paisagem.png",
    contentType: "image/png",
    size: 2048,
    status: "clean",
    previewStatus: "ready",
    createdAt: "2026-07-15T12:00:00.000Z",
    ...overrides,
  };
}

function stubMatchMedia(reduced: boolean) {
  window.matchMedia = ((query: string) =>
    ({
      matches: query.includes("reduce") ? reduced : false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }) as unknown as MediaQueryList) as typeof window.matchMedia;
}

beforeEach(() => {
  mockContent.mockReset().mockResolvedValue(new Blob(["original-bytes"]));
  onClose.mockReset();
  createObjectURL.mockReset();
  revokeObjectURL.mockReset();
  let created = 0;
  createObjectURL.mockImplementation((value: Blob) => {
    for (const [url, blob] of Object.entries(inlineBlobs)) {
      if (blob === value) return url;
    }
    return `blob:orig-${++created}`;
  });
  vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL });
  stubMatchMedia(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
  // @ts-expect-error -- restore jsdom's absence of matchMedia between tests.
  delete window.matchMedia;
});

describe("shell", () => {
  it("renders into document.body as a labelled dialog", () => {
    render(
      <AttachmentLightbox
        attachment={attachment()}
        inlineBlob={inlineBlobs["blob:preview-1"]}
        inlineIsOriginal={false}
        onClose={onClose}
      />,
    );

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog.parentElement?.parentElement).toBe(document.body);
    expect(screen.getByText("paisagem.png")).toBeInTheDocument();
  });

  it("offers safe download for clean images and hides it for non-clean images", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <AttachmentLightbox
        attachment={attachment({ status: "pending_scan" })}
        inlineBlob={inlineBlobs["blob:preview-1"]}
        inlineIsOriginal
        onClose={onClose}
      />,
    );
    expect(screen.queryByRole("button", { name: /baixar/i })).not.toBeInTheDocument();

    rerender(
      <AttachmentLightbox
        attachment={attachment({ status: "clean" })}
        inlineBlob={inlineBlobs["blob:preview-1"]}
        inlineIsOriginal
        context={{
          sender: { id: "u-1", displayName: "Ana" },
          conversationLabel: "#design",
          messageExcerpt: "Nova capa",
        }}
        onClose={onClose}
      />,
    );

    expect(screen.getByText("Ana")).toBeInTheDocument();
    expect(screen.getByText("#design")).toBeInTheDocument();
    expect(screen.getByText("Nova capa")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Baixar paisagem.png" }));
    await waitFor(() => expect(mockContent).toHaveBeenCalledWith("img-1"));
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalled());
  });

  it("focuses Fechar on open", () => {
    render(
      <AttachmentLightbox
        attachment={attachment()}
        inlineBlob={inlineBlobs["blob:preview-1"]}
        inlineIsOriginal={false}
        onClose={onClose}
      />,
    );

    expect(screen.getByRole("button", { name: "Fechar visualização ampliada" })).toHaveFocus();
  });

  it("closes on Escape", async () => {
    const user = userEvent.setup();
    render(
      <AttachmentLightbox
        attachment={attachment()}
        inlineBlob={inlineBlobs["blob:preview-1"]}
        inlineIsOriginal={false}
        onClose={onClose}
      />,
    );

    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on a backdrop click but not on a click inside the dialog", async () => {
    const user = userEvent.setup();
    render(
      <AttachmentLightbox
        attachment={attachment()}
        inlineBlob={inlineBlobs["blob:preview-1"]}
        inlineIsOriginal={false}
        onClose={onClose}
      />,
    );

    await user.click(screen.getByRole("dialog"));
    expect(onClose).not.toHaveBeenCalled();

    await user.click(screen.getByRole("dialog").parentElement as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on the Fechar button", async () => {
    const user = userEvent.setup();
    render(
      <AttachmentLightbox
        attachment={attachment()}
        inlineBlob={inlineBlobs["blob:preview-1"]}
        inlineIsOriginal={false}
        onClose={onClose}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Fechar visualização ampliada" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("resolution", () => {
  it("fetches the original after mount and shows the inline URL immediately meanwhile", async () => {
    mockContent.mockReturnValue(new Promise(() => {}));
    render(
      <AttachmentLightbox
        attachment={attachment()}
        inlineBlob={inlineBlobs["blob:preview-1"]}
        inlineIsOriginal={false}
        onClose={onClose}
      />,
    );

    expect(screen.getByRole("dialog").querySelector("img")).toHaveAttribute(
      "src",
      "blob:preview-1",
    );
    await waitFor(() => expect(mockContent).toHaveBeenCalledWith("img-1", expect.any(AbortSignal)));
  });

  it("swaps to the original once it resolves", async () => {
    render(
      <AttachmentLightbox
        attachment={attachment()}
        inlineBlob={inlineBlobs["blob:preview-1"]}
        inlineIsOriginal={false}
        onClose={onClose}
      />,
    );

    await waitFor(() =>
      expect(screen.getByRole("dialog").querySelector("img")).toHaveAttribute("src", "blob:orig-1"),
    );
  });

  it("does not fetch again when the inline URL is already the original", () => {
    render(
      <AttachmentLightbox
        attachment={attachment({ contentType: "image/webp" })}
        inlineBlob={inlineBlobs["blob:webp-original"]}
        inlineIsOriginal
        onClose={onClose}
      />,
    );

    expect(screen.getByRole("dialog").querySelector("img")).toHaveAttribute(
      "src",
      "blob:webp-original",
    );
    expect(mockContent).not.toHaveBeenCalled();
  });

  it("keeps showing the inline URL when the upgrade fetch fails", async () => {
    mockContent.mockRejectedValue(new Error("403"));
    render(
      <AttachmentLightbox
        attachment={attachment()}
        inlineBlob={inlineBlobs["blob:preview-1"]}
        inlineIsOriginal={false}
        onClose={onClose}
      />,
    );

    await waitFor(() => expect(mockContent).toHaveBeenCalled());
    expect(screen.getByRole("dialog").querySelector("img")).toHaveAttribute(
      "src",
      "blob:preview-1",
    );
  });

  it("revokes every URL it created — the original and its own copy of the inline bytes — when it unmounts", async () => {
    const { unmount } = render(
      <AttachmentLightbox
        attachment={attachment()}
        inlineBlob={inlineBlobs["blob:preview-1"]}
        inlineIsOriginal={false}
        onClose={onClose}
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole("dialog").querySelector("img")).toHaveAttribute("src", "blob:orig-1"),
    );

    unmount();

    expect(revokeObjectURL).toHaveBeenCalledWith("blob:orig-1");
    // Issue #675: the inline address is this component's own, minted from the
    // blob the card handed over, so it revokes that one too. The card's URL is
    // never touched here — it was never received.
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:preview-1");
  });
});

describe("GIF + reduced motion", () => {
  function gifAttachment(overrides: Partial<ChannelAttachment> = {}) {
    return attachment({ contentType: "image/gif", ...overrides });
  }

  beforeEach(() => stubMatchMedia(true));

  it("fetches just the static frame for the next GIF until playback is requested", async () => {
    mockPreview.mockResolvedValue(inlineBlobs["blob:static-preview"]);
    const first = attachment();
    const next = gifAttachment({ id: "next", filename: "next.gif" });
    render(
      <AttachmentLightbox
        attachment={first}
        messageImages={[first, next]}
        inlineBlob={inlineBlobs["blob:preview-1"]}
        inlineIsOriginal
        onClose={onClose}
      />,
    );
    await userEvent.keyboard("{ArrowRight}");
    expect(await screen.findByAltText("next.gif")).toHaveAttribute("src", "blob:static-preview");
    expect(mockPreview).toHaveBeenCalledWith("next", expect.any(AbortSignal));
    expect(mockContent).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Reproduzir animação" }));
    await waitFor(() =>
      expect(screen.getByAltText("next.gif")).toHaveAttribute("src", "blob:orig-1"),
    );
    expect(mockContent).toHaveBeenCalledWith("next", expect.any(AbortSignal));
  });

  it("shows the static preview and a play control instead of auto-fetching the original", () => {
    render(
      <AttachmentLightbox
        attachment={gifAttachment()}
        inlineBlob={inlineBlobs["blob:static-preview"]}
        inlineIsOriginal={false}
        onClose={onClose}
      />,
    );

    expect(screen.getByRole("dialog").querySelector("img")).toHaveAttribute(
      "src",
      "blob:static-preview",
    );
    expect(mockContent).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Reproduzir animação" })).toBeInTheDocument();
  });

  it("fetches and shows the animated original once the user presses play", async () => {
    const user = userEvent.setup();
    render(
      <AttachmentLightbox
        attachment={gifAttachment()}
        inlineBlob={inlineBlobs["blob:static-preview"]}
        inlineIsOriginal={false}
        onClose={onClose}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Reproduzir animação" }));

    await waitFor(() =>
      expect(screen.getByRole("dialog").querySelector("img")).toHaveAttribute("src", "blob:orig-1"),
    );
    expect(screen.queryByRole("button", { name: "Reproduzir animação" })).not.toBeInTheDocument();
  });

  it("shows no play control when the card already sent the animated original", () => {
    render(
      <AttachmentLightbox
        attachment={gifAttachment()}
        inlineBlob={inlineBlobs["blob:already-animated"]}
        inlineIsOriginal
        onClose={onClose}
      />,
    );

    expect(screen.queryByRole("button", { name: "Reproduzir animação" })).not.toBeInTheDocument();
    expect(mockContent).not.toHaveBeenCalled();
  });
});

describe("on-demand image loading (issue #1201)", () => {
  it("shows loading state and then renders the fetched original when inlineBlob is null", async () => {
    let resolveFetch!: (blob: Blob) => void;
    mockContent.mockImplementationOnce(
      () =>
        new Promise<Blob>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    render(
      <AttachmentLightbox
        attachment={attachment({
          id: "webp-1",
          filename: "banner.webp",
          contentType: "image/webp",
        })}
        inlineBlob={null}
        inlineIsOriginal={false}
        onClose={onClose}
      />,
    );

    expect(screen.getByRole("progressbar", { name: "Carregando imagem…" })).toBeInTheDocument();
    expect(screen.getByRole("dialog").querySelector("img")).toBeNull();

    resolveFetch(new Blob(["webp-bytes"]));

    await waitFor(() =>
      expect(screen.getByRole("dialog").querySelector("img")).toHaveAttribute("src", "blob:orig-1"),
    );
    expect(mockContent).toHaveBeenCalledWith("webp-1", expect.any(AbortSignal));
  });

  it("shows an error state when fetching an on-demand image fails", async () => {
    mockContent.mockRejectedValueOnce(new Error("503"));
    render(
      <AttachmentLightbox
        attachment={attachment({
          id: "webp-2",
          filename: "broken.webp",
          contentType: "image/webp",
        })}
        inlineBlob={null}
        inlineIsOriginal={false}
        onClose={onClose}
      />,
    );

    expect(await screen.findByText("Não foi possível carregar a imagem.")).toBeInTheDocument();
    expect(screen.getByRole("dialog").querySelector("img")).toBeNull();
  });
});

describe("ImageRenderer integration (issue #1202)", () => {
  it("renders the image through ImageRenderer with fit mode and accessible alt text", () => {
    render(
      <AttachmentLightbox
        attachment={attachment({ filename: "diagrama.png" })}
        inlineBlob={inlineBlobs["blob:preview-1"]}
        inlineIsOriginal
        onClose={onClose}
      />,
    );

    const stage = screen.getByTestId("attachment-image-renderer");
    expect(stage).toHaveAttribute("data-fit-mode", "fit");
    expect(screen.getByAltText("diagrama.png")).toBeInTheDocument();
  });

  it("shows an error state when the inline original fails to decode", async () => {
    render(
      <AttachmentLightbox
        attachment={attachment({ filename: "corrompida.png" })}
        inlineBlob={inlineBlobs["blob:preview-1"]}
        inlineIsOriginal
        onClose={onClose}
      />,
    );

    const img = screen.getByAltText("corrompida.png");
    img.dispatchEvent(new Event("error"));

    expect(await screen.findByText("Não foi possível carregar a imagem.")).toBeInTheDocument();
    expect(screen.getByRole("dialog").querySelector("img")).toBeNull();
  });

  it("falls back to the inline preview when the upgraded original fails to decode", async () => {
    render(
      <AttachmentLightbox
        attachment={attachment({ filename: "upgrade.png" })}
        inlineBlob={inlineBlobs["blob:preview-1"]}
        inlineIsOriginal={false}
        onClose={onClose}
      />,
    );

    const img = screen.getByAltText("upgrade.png");
    await waitFor(() => expect(img).toHaveAttribute("src", "blob:orig-1"));

    img.dispatchEvent(new Event("error"));
    await waitFor(() => expect(img).toHaveAttribute("src", "blob:preview-1"));
  });
});
