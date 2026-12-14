import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import ComposerButton from "./ComposerButton";

it("describes focus without repeating the action and consumes Escape before the reply or edit", async () => {
  const cancel = vi.fn();
  const user = userEvent.setup();
  render(
    <div onKeyDownCapture={cancel}>
      <ComposerButton aria-label="Itálico" hint="Aplicar (Ctrl+I)" />
    </div>,
  );
  const button = screen.getByRole("button", { name: "Itálico" });
  await user.tab();
  cancel.mockClear();
  const tip = screen.getByRole("tooltip");
  expect(button).toHaveAttribute("aria-describedby", tip.id);
  expect(button).toHaveAccessibleDescription(/Aplicar \(Ctrl\+I\)/);
  expect(button).not.toHaveAccessibleDescription(/Itálico/);
  await user.keyboard("{Escape}");
  expect(cancel).not.toHaveBeenCalled();
  expect(screen.queryByRole("tooltip")).toBeNull();
  expect(button).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(cancel).toHaveBeenCalledOnce();
});

it("cancels pending hover and dismisses on scroll, click, disable and unmount", () => {
  vi.useFakeTimers();
  try {
    const click = vi.fn();
    const { rerender, unmount } = render(
      <ComposerButton aria-label="Enviar mensagem" onClick={click} />,
    );
    const button = screen.getByRole("button");
    const appear = () => {
      fireEvent.pointerEnter(button, { pointerType: "mouse" });
      act(() => vi.advanceTimersByTime(350));
      expect(screen.getByRole("tooltip")).toHaveTextContent("Enviar mensagem");
    };
    fireEvent.pointerEnter(button, { pointerType: "mouse" });
    fireEvent.pointerLeave(button);
    fireEvent.pointerEnter(button, { pointerType: "mouse" });
    fireEvent.keyDown(document, { key: "Escape" });
    act(() => vi.advanceTimersByTime(350));
    expect(screen.queryByRole("tooltip")).toBeNull();
    appear();
    fireEvent.scroll(window);
    expect(screen.queryByRole("tooltip")).toBeNull();
    appear();
    fireEvent.click(button);
    expect(click).toHaveBeenCalledOnce();
    expect(screen.queryByRole("tooltip")).toBeNull();
    appear();
    rerender(<ComposerButton aria-label="Enviar mensagem" disabled hint="Aguarde o envio" />);
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(button).toHaveAttribute("aria-description", "Aguarde o envio");
    appear();
    expect(screen.getByRole("tooltip")).toHaveTextContent("Aguarde o envio");
    unmount();
    expect(screen.queryByRole("tooltip")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
