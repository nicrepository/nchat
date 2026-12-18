import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import AttachmentViewerShell from "./AttachmentViewerShell";

afterEach(() => {
  document.body.style.overflow = "";
});

describe("AttachmentViewerShell", () => {
  it("mounts a fullscreen accessible dialog in document.body, focuses close, and locks body scroll", () => {
    document.body.style.overflow = "auto";
    const { unmount } = render(
      <AttachmentViewerShell
        titleId="viewer-title"
        title="contrato.pdf"
        closeLabel="Fechar visualização"
        onClose={vi.fn()}
      >
        <div>Conteúdo</div>
      </AttachmentViewerShell>,
    );

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAttribute("aria-labelledby", "viewer-title");
    expect(dialog.parentElement?.parentElement).toBe(document.body);
    expect(screen.getByText("contrato.pdf")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Fechar visualização" })).toHaveFocus();
    expect(document.body.style.overflow).toBe("hidden");

    unmount();
    expect(document.body.style.overflow).toBe("auto");
  });

  it("closes on Escape, backdrop click, and close button, ignoring clicks inside the dialog", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(
      <AttachmentViewerShell
        titleId="viewer-title"
        title="contrato.pdf"
        closeLabel="Fechar visualização"
        onClose={onClose}
      >
        <div>Conteúdo</div>
      </AttachmentViewerShell>,
    );

    await user.click(screen.getByRole("dialog"));
    expect(onClose).not.toHaveBeenCalled();

    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("dialog").parentElement as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(2);

    await user.click(screen.getByRole("button", { name: "Fechar visualização" }));
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("traps Tab and Shift+Tab focus within enabled dialog controls", async () => {
    const user = userEvent.setup();
    render(
      <AttachmentViewerShell
        titleId="viewer-title"
        title="contrato.pdf"
        closeLabel="Fechar visualização"
        onClose={vi.fn()}
        actions={<button type="button">Ação extra</button>}
        toolbar={<button type="button">Zoom</button>}
      >
        <div>Conteúdo</div>
      </AttachmentViewerShell>,
    );

    const buttons = screen.getAllByRole("button");
    const first = buttons[0];
    const last = buttons[buttons.length - 1];

    last.focus();
    await user.tab();
    expect(first).toHaveFocus();

    await user.tab({ shift: true });
    expect(last).toHaveFocus();
  });

  it("renders loading state and transitions cleanly to content", () => {
    const { rerender } = render(
      <AttachmentViewerShell
        titleId="viewer-title"
        title="contrato.pdf"
        closeLabel="Fechar visualização"
        onClose={vi.fn()}
        loading
        loadingLabel="Carregando anexo…"
      >
        <div>Pronto</div>
      </AttachmentViewerShell>,
    );

    expect(screen.getByRole("progressbar", { name: "Carregando anexo…" })).toBeInTheDocument();
    expect(screen.getByText("Carregando anexo…")).toBeInTheDocument();
    expect(screen.queryByText("Pronto")).not.toBeInTheDocument();

    rerender(
      <AttachmentViewerShell
        titleId="viewer-title"
        title="contrato.pdf"
        closeLabel="Fechar visualização"
        onClose={vi.fn()}
        loading={false}
      >
        <div>Pronto</div>
      </AttachmentViewerShell>,
    );

    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(screen.getByText("Pronto")).toBeInTheDocument();
  });

  it("renders error state with retry action and alert/toolbar slots", async () => {
    const onRetry = vi.fn();
    const user = userEvent.setup();
    render(
      <AttachmentViewerShell
        titleId="viewer-title"
        title="contrato.pdf"
        closeLabel="Fechar visualização"
        onClose={vi.fn()}
        alert={<p>Aviso de download</p>}
        toolbar={<span>Toolbar</span>}
        error="Falha ao carregar"
        onRetry={onRetry}
      >
        <div>Pronto</div>
      </AttachmentViewerShell>,
    );

    expect(screen.getByText("Aviso de download")).toBeInTheDocument();
    expect(screen.getByText("Toolbar")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Falha ao carregar");
    expect(screen.queryByText("Pronto")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Tentar novamente" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
