import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import LinkInterstitialDialog from "../chat/LinkInterstitialDialog";
import type { MessageLink } from "../chat/messageLinks";
import { setRedesign } from "./appearance";

const link: MessageLink = {
  ordinal: 0,
  targetKey: "t",
  text: "https://exemplo.org/x",
  url: "https://exemplo.org/x",
  hostname: "exemplo.org",
  safety: "unknown",
  click: "interstitial",
  href: "",
  updatedAt: "2026-01-05T09:00:00Z",
};

function open(onRecheck?: () => Promise<undefined>) {
  const onClose = vi.fn();
  render(
    <LinkInterstitialDialog
      link={link}
      trigger={null}
      onClose={onClose}
      onRecheck={onRecheck}
      sentBy={{ name: "Ana", at: "2026-01-05T09:00:00Z" }}
    />,
  );
  return onClose;
}

beforeEach(() => setRedesign(true));
afterEach(() => setRedesign(false));

describe("an unverified link in the redesign", () => {
  it("says where it leads and who sent it, without claiming danger, and asks nothing by itself", () => {
    const recheck = vi.fn();
    open(recheck);
    const dialog = screen.getByRole("dialog", { name: "Este link ainda não foi verificado" });
    expect(dialog).toHaveAccessibleDescription(/não quer dizer que ele seja perigoso/);
    expect(dialog).toHaveTextContent("exemplo.org");
    expect(dialog).toHaveTextContent(/Enviado por Ana às \d\d:\d\d/);
    expect(screen.getByRole("button", { name: "Cancelar" })).toHaveFocus();
    expect(screen.getByRole("link", { name: "Abrir mesmo assim" })).toHaveAttribute(
      "rel",
      "noopener noreferrer",
    );
    expect(recheck).not.toHaveBeenCalled();
  });

  it("asks once, says it is asking, and says when there was no answer", async () => {
    let answer!: (value: undefined) => void;
    const recheck = vi.fn(() => new Promise<undefined>((done) => (answer = done)));
    open(recheck);
    fireEvent.click(screen.getByRole("button", { name: "Verificar novamente" }));
    expect(screen.getByRole("button", { name: "Verificando…" })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Consultando");
    await act(async () => answer(undefined));
    expect(screen.getByRole("status")).toHaveTextContent("ainda não tem resposta");
    // The server decides when it may be asked again; this dialog does not insist.
    expect(screen.queryByRole("button", { name: /Verific/ })).not.toBeInTheDocument();
    expect(recheck).toHaveBeenCalledOnce();
  });

  it("does not offer to ask when the message cannot be asked about", () => {
    const onClose = open();
    expect(screen.queryByRole("button", { name: /Verific/ })).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});
