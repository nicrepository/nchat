import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ComposerScheduleButton } from "../scheduled/ComposerScheduleButton";
import { ComposerSheet, SheetLabel, SheetTitle } from "./ComposerSheet";

// jsdom has the element, not its modal behaviour.
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});

afterEach(() => {
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});

const opener = () => screen.getByRole("button", { name: "Mais opções da mensagem" });

it("closes before what it opens, which goes back to the button that stayed", async () => {
  const user = userEvent.setup();
  const onPick = vi.fn();
  render(
    <ComposerSheet disabled={false}>
      <ComposerScheduleButton disabled={false} onPick={onPick} />
    </ComposerSheet>,
  );
  await user.click(opener());
  const sheet = screen.getByRole("dialog", { name: "Mais opções da mensagem" });
  await user.click(screen.getByRole("button", { name: "Agendar envio" }));
  expect(sheet).not.toHaveAttribute("open");
  const dialog = await screen.findByRole("dialog", { name: "Agendar envio" });
  fireEvent.keyDown(dialog, { key: "Escape" });
  await waitFor(() => expect(opener()).toHaveFocus());
  expect(onPick).not.toHaveBeenCalled();
});

it("closes with a tap on the backdrop, not with one inside", async () => {
  const user = userEvent.setup();
  render(
    <ComposerSheet disabled={false}>
      <p>dentro</p>
    </ComposerSheet>,
  );
  await user.click(opener());
  const sheet = screen.getByRole("dialog");
  await user.click(screen.getByText("dentro"));
  expect(sheet).toHaveAttribute("open");
  fireEvent.click(sheet);
  expect(sheet).not.toHaveAttribute("open");
});

it("spells controls out only inside the sheet", async () => {
  const words = (
    <>
      <SheetTitle>Formatar</SheetTitle>
      <SheetLabel value="Urgente">Prioridade</SheetLabel>
    </>
  );
  const { unmount } = render(words);
  expect(screen.queryByText("Formatar")).toBeNull();
  expect(screen.queryByText("Prioridade")).toBeNull();
  unmount();
  render(<ComposerSheet disabled={false}>{words}</ComposerSheet>);
  expect(screen.getByText("Formatar")).toBeInTheDocument();
  expect(screen.getByText("Prioridade")).toBeInTheDocument();
  expect(screen.getByText("Urgente")).toBeInTheDocument();
});

it("opens over its own button where it is anchored", async () => {
  const user = userEvent.setup();
  render(
    <ComposerSheet disabled={false} label="Mais opções de formatação" icon="more_vert" anchored>
      <p>dentro</p>
    </ComposerSheet>,
  );
  const button = screen.getByRole("button", { name: "Mais opções de formatação" });
  button.getBoundingClientRect = () => new DOMRect(300, window.innerHeight - 60, 44, 44);
  await user.click(button);
  const sheet = screen.getByRole("dialog", { name: "Mais opções de formatação" });
  expect(sheet).toHaveAttribute("open");
  expect([sheet.style.left, sheet.style.bottom]).toEqual(["300px", "68px"]);
});
