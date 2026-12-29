import { act, render, screen, waitFor } from "@testing-library/react";
import { createPortal } from "react-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useState } from "react";

import { docksAsSheet, useBackClosesOverlay, useSheetVeil } from "./phone";
import { setRedesign } from "./appearance";

/** The platform's Back: only the last watcher alive answers it. */
class FakeCloseWatcher {
  static live: FakeCloseWatcher[] = [];
  onclose: (() => void) | null = null;
  constructor() {
    FakeCloseWatcher.live.push(this);
  }
  destroy() {
    FakeCloseWatcher.live = FakeCloseWatcher.live.filter((watcher) => watcher !== this);
  }
}

/** True when something took it, false when the browser would leave the screen. */
async function systemBack() {
  const watcher = FakeCloseWatcher.live.at(-1);
  await act(async () => {
    watcher?.destroy();
    watcher?.onclose?.();
  });
  return Boolean(watcher);
}

function Overlay({ name, role }: { name: string; role: "menu" | "dialog" }) {
  const [open, setOpen] = useState(true);
  if (!open) return null;
  return createPortal(
    <div>
      <div
        role={role}
        aria-label={name}
        tabIndex={-1}
        onKeyDown={(event) => event.key === "Escape" && setOpen(false)}
      />
    </div>,
    document.body,
  );
}

function App({ active, children }: { active: boolean; children?: React.ReactNode }) {
  useBackClosesOverlay(active);
  return children;
}

beforeEach(() => {
  FakeCloseWatcher.live = [];
  vi.stubGlobal("CloseWatcher", FakeCloseWatcher);
});

afterEach(() => {
  vi.unstubAllGlobals();
  setRedesign(false);
});

it("closes one overlay per Back, from the top, and then lets Back through", async () => {
  const { rerender } = render(<App active />);
  expect(await systemBack()).toBe(false);
  await act(async () =>
    rerender(
      <App active>
        <Overlay name="baixo" role="dialog" />
        <Overlay name="cima" role="dialog" />
      </App>,
    ),
  );
  expect(await systemBack()).toBe(true);
  expect(screen.queryByRole("dialog", { name: "cima" })).toBeNull();
  expect(screen.getByRole("dialog", { name: "baixo" })).toBeInTheDocument();
  expect(await systemBack()).toBe(true);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(await systemBack()).toBe(false);
});

it("leaves alone the Escape key, which whatever is open already answered", async () => {
  render(
    <App active>
      <Overlay name="baixo" role="dialog" />
      <Overlay name="cima" role="dialog" />
    </App>,
  );
  const press = (type: string) => window.dispatchEvent(new KeyboardEvent(type, { key: "Escape" }));
  press("keydown");
  expect(await systemBack()).toBe(true);
  expect(screen.getAllByRole("dialog")).toHaveLength(2);
  press("keyup");
  expect(await systemBack()).toBe(true);
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
});

it("gives Back up as soon as the overlay closes by itself, or the phone view ends", async () => {
  const overlay = <Overlay name="folha" role="dialog" />;
  const { rerender } = render(<App active>{overlay}</App>);
  expect(FakeCloseWatcher.live).toHaveLength(1);
  await act(async () => rerender(<App active />));
  expect(FakeCloseWatcher.live).toHaveLength(0);
  await act(async () => rerender(<App active>{overlay}</App>));
  expect(FakeCloseWatcher.live).toHaveLength(1);
  await act(async () => rerender(<App active={false}>{overlay}</App>));
  expect(FakeCloseWatcher.live).toHaveLength(0);
});

it("changes nothing where the platform has no such Back", () => {
  vi.stubGlobal("CloseWatcher", undefined);
  render(
    <App active>
      <Overlay name="folha" role="dialog" />
    </App>,
  );
  expect(screen.getByRole("dialog")).toBeInTheDocument();
});

it("docks a menu only on a phone in the redesign", () => {
  const menu = document.createElement("div");
  const place = () => {
    menu.style.top = "10px";
    menu.style.left = "20px";
    return docksAsSheet(menu);
  };
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("767") }));
  expect(place()).toBe(false);
  setRedesign(true);
  expect(place()).toBe(true);
  expect([menu.style.top, menu.style.left]).toEqual(["", ""]);
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  expect(place()).toBe(false);
  expect(menu.style.top).toBe("10px");
});

it("marks the page while a menu is docked over it", async () => {
  function Veil({ active }: { active: boolean }) {
    useSheetVeil(active);
    return null;
  }
  const { rerender } = render(<Veil active />);
  const menu = document.createElement("div");
  menu.className = "chat-sidebar__actions-menu";
  document.body.append(menu);
  await waitFor(() => expect(document.body).toHaveAttribute("data-sheet-open"));
  menu.remove();
  await waitFor(() => expect(document.body).not.toHaveAttribute("data-sheet-open"));
  document.body.append(menu);
  await waitFor(() => expect(document.body).toHaveAttribute("data-sheet-open"));
  rerender(<Veil active={false} />);
  expect(document.body).not.toHaveAttribute("data-sheet-open");
  menu.remove();
});
