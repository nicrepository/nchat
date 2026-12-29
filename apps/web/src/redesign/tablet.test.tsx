import { useRef } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { useNarrow } from "../chat/useNavDrawer";
import { setRedesign } from "./appearance";
import { useCoversPage, useTablet } from "./tablet";

function screenOf(width: number) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: width <= Number(/max-width: ([\d.]+)px/.exec(query)?.[1] ?? 0),
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

beforeEach(() => setRedesign(true));
afterEach(() => {
  setRedesign(false);
  vi.unstubAllGlobals();
});

function Band() {
  const bands = [useNarrow() && "narrow", useTablet() && "tablet"].filter(Boolean);
  return <output>{bands.join() || "wide"}</output>;
}

it.each([
  [360, true, "narrow"],
  [767, true, "narrow"],
  [768, true, "tablet"],
  [1023, true, "tablet"],
  [1024, true, "wide"],
  [767, false, "narrow"],
  [834, false, "narrow"],
  [1024, false, "wide"],
])("at %i, with the redesign %s, it is %s", (width, redesign, band) => {
  setRedesign(redesign);
  screenOf(width);
  render(<Band />);
  expect(screen.getByRole("status")).toHaveTextContent(band);
});

function Page({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <div className="chat-app">
      <aside className="chat-sidebar" data-testid="list" />
      <main className="chat-app__main" data-testid="main">
        <div className="chat-msg-area__conversation" data-testid="conversation" />
        {open && <Panel onClose={onClose} />}
      </main>
      <p data-testid="notice" />
    </div>
  );
}

function Panel({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLElement>(null);
  useCoversPage(ref, onClose);
  return (
    <section ref={ref} data-testid="panel">
      <button>Fechar</button>
    </section>
  );
}

const inert = () =>
  ["list", "main", "conversation", "notice"].filter((id) => screen.getByTestId(id).inert);

it("puts what it covers out of reach, and gives it back", () => {
  screenOf(834);
  const { rerender } = render(<Page open onClose={() => {}} />);
  // Never the part the panel is in, nor a notice.
  expect(inert()).toEqual(["list", "conversation"]);
  rerender(<Page open={false} onClose={() => {}} />);
  expect(inert()).toEqual([]);
});

it("closes with a tap on the page, not with one on itself", () => {
  screenOf(834);
  const onClose = vi.fn();
  render(<Page open onClose={onClose} />);
  const panel = screen.getByTestId("panel");
  panel.getBoundingClientRect = () => new DOMRect(480, 16, 340, 1000);
  fireEvent.click(panel, { clientX: 500, clientY: 100 });
  fireEvent.click(screen.getByRole("button"), { clientX: 10, clientY: 10 });
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(panel, { clientX: 100, clientY: 100 });
  expect(onClose).toHaveBeenCalledOnce();
});

it("covers nothing where the panel has a place of its own", () => {
  screenOf(1280);
  render(<Page open onClose={() => {}} />);
  expect(inert()).toEqual([]);
});
