import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { WhatsNewEdition } from "./editions";
import WhatsNewDialog from "./WhatsNewDialog";

const edition: WhatsNewEdition = {
  seq: 9,
  version: "9.9.0",
  items: [
    {
      title: "Primeira novidade",
      body: "Texto da primeira.",
      media: {
        kind: "video",
        sources: [{ src: "/loop.mp4", type: "video/mp4" }],
        poster: "/loop.webp",
        alt: "Loop da primeira",
      },
    },
    {
      title: "Segunda novidade",
      body: "Texto da segunda.",
      media: { kind: "image", src: "/second.webp", alt: "Imagem da segunda" },
    },
    { title: "Terceira novidade", body: "Texto da terceira." },
  ],
};

function stubReducedMotion(reduce: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({ matches: reduce, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("WhatsNewDialog (issue #1362)", () => {
  it("names the dialog after the current item and walks through the edition", async () => {
    stubReducedMotion(false);
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<WhatsNewDialog edition={edition} onClose={onClose} />);

    const dialog = screen.getByRole("dialog", { name: "Primeira novidade" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveFocus();
    expect(screen.getByText("Novidades da versão 9.9.0")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Anterior" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Próximo" }));
    expect(screen.getByRole("dialog", { name: "Segunda novidade" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Imagem da segunda" })).toBeInTheDocument();

    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    expect(screen.getByRole("dialog", { name: "Terceira novidade" })).toBeInTheDocument();
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    expect(screen.getByRole("dialog", { name: "Terceira novidade" })).toBeInTheDocument();

    fireEvent.keyDown(dialog, { key: "ArrowLeft" });
    expect(screen.getByRole("dialog", { name: "Segunda novidade" })).toBeInTheDocument();

    const progress = screen.getByRole("list", { name: "Novidades" });
    await user.click(within(progress).getByRole("button", { name: /Novidade 3 de 3/ }));
    expect(within(progress).getByRole("button", { name: /Novidade 3 de 3/ })).toHaveAttribute(
      "aria-current",
      "step",
    );

    await user.click(screen.getByRole("button", { name: "Entendi" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on Escape, on the close button and outside the card, not inside it", async () => {
    stubReducedMotion(false);
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<WhatsNewDialog edition={edition} onClose={onClose} />);

    await user.click(screen.getByText("Texto da primeira."));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await user.click(screen.getByRole("button", { name: "Fechar novidades" }));
    await user.click(screen.getByTestId("whats-new-backdrop"));
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("plays a loop muted and inline, and shows its still poster with reduced motion", () => {
    stubReducedMotion(false);
    const { container, unmount } = render(<WhatsNewDialog edition={edition} onClose={vi.fn()} />);
    const video = container.ownerDocument.querySelector("video");
    expect(video).not.toBeNull();
    expect(video?.muted).toBe(true);
    expect(video).toHaveAttribute("loop");
    expect(video).toHaveAttribute("playsinline");
    expect(video).toHaveAttribute("poster", "/loop.webp");
    unmount();

    stubReducedMotion(true);
    render(<WhatsNewDialog edition={edition} onClose={vi.fn()} />);
    expect(document.querySelector("video")).toBeNull();
    expect(screen.getByRole("img", { name: "Loop da primeira" })).toHaveAttribute(
      "src",
      "/loop.webp",
    );
  });

  it("returns focus to what had it before opening", () => {
    stubReducedMotion(false);
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const { unmount } = render(<WhatsNewDialog edition={edition} onClose={vi.fn()} />);
    expect(opener).not.toHaveFocus();
    unmount();
    expect(opener).toHaveFocus();
    opener.remove();
  });
});
