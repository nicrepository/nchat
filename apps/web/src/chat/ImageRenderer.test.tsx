import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ImageRenderer from "./ImageRenderer";

interface ObserverInstance {
  callback: ResizeObserverCallback;
  targets: Set<Element>;
  disconnect: ReturnType<typeof vi.fn<() => void>>;
}

let observers: ObserverInstance[] = [];

function stubResizeObserver() {
  observers = [];
  class MockResizeObserver {
    private readonly record: ObserverInstance;

    constructor(callback: ResizeObserverCallback) {
      this.record = {
        callback,
        targets: new Set(),
        disconnect: vi.fn(),
      };
      observers.push(this.record);
    }

    observe(target: Element) {
      this.record.targets.add(target);
    }

    unobserve(target: Element) {
      this.record.targets.delete(target);
    }

    disconnect() {
      this.record.disconnect();
    }
  }
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
}

function emitResize(width: number, height: number) {
  act(() => {
    for (const observer of observers) {
      const entries = [...observer.targets].map(
        (target) =>
          ({
            target,
            contentRect: { width, height } as DOMRectReadOnly,
          }) as ResizeObserverEntry,
      );
      observer.callback(entries, {} as ResizeObserver);
    }
  });
}

function setNaturalSize(img: HTMLImageElement, width: number, height: number) {
  Object.defineProperty(img, "naturalWidth", { configurable: true, value: width });
  Object.defineProperty(img, "naturalHeight", { configurable: true, value: height });
  Object.defineProperty(img, "complete", { configurable: true, value: width > 0 && height > 0 });
}

beforeEach(() => {
  stubResizeObserver();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ImageRenderer", () => {
  it("fits landscape, portrait, and square images cleanly inside the viewport without cropping", () => {
    const { rerender } = render(<ImageRenderer src="blob:land" alt="landscape.png" />);
    const stage = screen.getByTestId("attachment-image-renderer");
    const img = screen.getByAltText("landscape.png") as HTMLImageElement;

    emitResize(1000, 600);
    setNaturalSize(img, 2400, 1200);
    fireEvent.load(img);
    expect(stage).toHaveAttribute("data-fit-mode", "fit");
    expect(stage).toHaveAttribute("data-fit-scale", "0.4167");
    expect(img.style.width).toBe("1000px");
    expect(img.style.height).toBe("500px");

    rerender(<ImageRenderer src="blob:port" alt="portrait.png" />);
    setNaturalSize(img, 1200, 2400);
    fireEvent.load(img);
    expect(stage).toHaveAttribute("data-fit-scale", "0.25");
    expect(img.style.width).toBe("300px");
    expect(img.style.height).toBe("600px");

    rerender(<ImageRenderer src="blob:square" alt="square.png" />);
    setNaturalSize(img, 1200, 1200);
    fireEvent.load(img);
    expect(stage).toHaveAttribute("data-fit-scale", "0.5");
    expect(img.style.width).toBe("600px");
    expect(img.style.height).toBe("600px");
  });

  it("never upscales an image smaller than the viewport", () => {
    render(<ImageRenderer src="blob:small" alt="icon.png" />);
    const stage = screen.getByTestId("attachment-image-renderer");
    const img = screen.getByAltText("icon.png") as HTMLImageElement;

    emitResize(1000, 600);
    setNaturalSize(img, 120, 80);
    fireEvent.load(img);

    expect(stage).toHaveAttribute("data-fit-scale", "1");
    expect(img.style.width).toBe("120px");
    expect(img.style.height).toBe("80px");
  });

  it("recalculates fit when the viewport resizes and disconnects observer on unmount", () => {
    const { unmount } = render(<ImageRenderer src="blob:land" alt="landscape.png" />);
    const stage = screen.getByTestId("attachment-image-renderer");
    const img = screen.getByAltText("landscape.png") as HTMLImageElement;

    emitResize(1000, 600);
    setNaturalSize(img, 2000, 1000);
    fireEvent.load(img);
    expect(img.style.width).toBe("1000px");
    expect(img.style.height).toBe("500px");

    emitResize(400, 600);
    expect(stage).toHaveAttribute("data-fit-scale", "0.2");
    expect(img.style.width).toBe("400px");
    expect(img.style.height).toBe("200px");

    unmount();
    expect(observers[0]?.disconnect).toHaveBeenCalledTimes(1);
  });

  it("recalculates fit when src upgrades from preview to original", () => {
    const { rerender } = render(<ImageRenderer src="blob:preview" alt="photo.png" />);
    const img = screen.getByAltText("photo.png") as HTMLImageElement;

    emitResize(1000, 600);
    setNaturalSize(img, 600, 300);
    fireEvent.load(img);
    expect(img.style.width).toBe("600px");
    expect(img.style.height).toBe("300px");

    setNaturalSize(img, 2400, 1200);
    rerender(<ImageRenderer src="blob:original" alt="photo.png" />);
    expect(img.style.width).toBe("1000px");
    expect(img.style.height).toBe("500px");
  });

  it("falls back to measuring clientWidth/clientHeight minus padding when ResizeObserver is absent", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    const originalStyle = window.getComputedStyle;
    vi.spyOn(window, "getComputedStyle").mockImplementation((el) => {
      const base = originalStyle(el);
      if (el instanceof HTMLElement && el.classList.contains("image-renderer")) {
        return {
          ...base,
          paddingLeft: "16px",
          paddingRight: "16px",
          paddingTop: "16px",
          paddingBottom: "16px",
        } as CSSStyleDeclaration;
      }
      return base;
    });
    const origW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    const origH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get: () => 832,
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get: () => 632,
    });

    render(<ImageRenderer src="blob:fallback" alt="fallback.png" />);
    const img = screen.getByAltText("fallback.png") as HTMLImageElement;
    setNaturalSize(img, 1600, 800);
    fireEvent.load(img);

    expect(img.style.width).toBe("800px");
    expect(img.style.height).toBe("400px");

    if (origW) Object.defineProperty(HTMLElement.prototype, "clientWidth", origW);
    if (origH) Object.defineProperty(HTMLElement.prototype, "clientHeight", origH);
    vi.restoreAllMocks();
  });

  it("omits inline sizing when viewport or image dimensions are zero and forwards overlay and decode errors", () => {
    const onDecodeError = vi.fn();
    render(
      <ImageRenderer
        src="blob:zero"
        alt="zero.png"
        overlay={<button type="button">Overlay</button>}
        onDecodeError={onDecodeError}
      />,
    );
    const stage = screen.getByTestId("attachment-image-renderer");
    const img = screen.getByAltText("zero.png") as HTMLImageElement;

    expect(stage).not.toHaveAttribute("data-fit-scale");
    expect(img.style.width).toBe("");
    expect(screen.getByRole("button", { name: "Overlay" })).toBeInTheDocument();

    fireEvent.error(img);
    expect(onDecodeError).toHaveBeenCalledTimes(1);
  });
});

function setupFittedImage(
  image: { width: number; height: number },
  viewport = { width: 1000, height: 600 },
  resetKey = "img-1",
) {
  const result = render(<ImageRenderer src="blob:img" alt="photo.png" resetKey={resetKey} />);
  const stage = screen.getByTestId("attachment-image-renderer");
  const img = screen.getByAltText("photo.png") as HTMLImageElement;
  emitResize(viewport.width, viewport.height);
  setNaturalSize(img, image.width, image.height);
  fireEvent.load(img);
  return { ...result, stage, img };
}

function dispatchPointer(
  target: Element,
  type: "pointerDown" | "pointerMove" | "pointerUp" | "pointerCancel",
  init: { pointerId?: number; clientX: number; clientY: number; pointerType?: string },
) {
  fireEvent[type](target, {
    pointerId: init.pointerId ?? 1,
    clientX: init.clientX,
    clientY: init.clientY,
    pointerType: init.pointerType ?? "mouse",
  });
}

describe("ImageRenderer zoom, pan, and reset (issue #1203)", () => {
  it("zooms via toolbar buttons with bounded min/max states and resets to fit", async () => {
    const user = userEvent.setup();
    const { stage, img } = setupFittedImage({ width: 2000, height: 1000 });

    const zoomOut = screen.getByRole("button", { name: "Reduzir zoom" });
    const zoomIn = screen.getByRole("button", { name: "Aumentar zoom" });
    const level = screen.getByTestId("image-renderer-zoom-level");

    expect(zoomOut).toBeDisabled();
    expect(level).toHaveTextContent("50%");
    expect(screen.queryByRole("button", { name: "Ajustar à tela" })).not.toBeInTheDocument();

    await user.click(zoomIn); // 1.5x
    expect(stage).toHaveAttribute("data-fit-mode", "zoomed");
    expect(stage).toHaveAttribute("data-zoom", "1.5");
    expect(stage).toHaveAttribute("data-can-pan", "true");
    expect(level).toHaveTextContent("75%");
    expect(img.style.transform).toContain("scale(1.5)");

    await user.click(zoomIn); // 2x
    await user.click(zoomIn); // 3x
    await user.click(zoomIn); // 4x
    expect(zoomIn).toBeDisabled();
    expect(level).toHaveTextContent("200%");

    await user.click(screen.getByRole("button", { name: "Ajustar à tela" }));
    expect(stage).toHaveAttribute("data-fit-mode", "fit");
    expect(stage).toHaveAttribute("data-zoom", "1");
    expect(stage).toHaveAttribute("data-can-pan", "false");
    expect(img.style.transform).toBe("");
    expect(zoomOut).toBeDisabled();
  });

  it("never drags images that fit in the viewport, including zoomed small images", async () => {
    const user = userEvent.setup();
    const { stage } = setupFittedImage({ width: 64, height: 64 });

    dispatchPointer(stage, "pointerDown", { clientX: 200, clientY: 200 });
    dispatchPointer(stage, "pointerMove", { clientX: 350, clientY: 260 });
    dispatchPointer(stage, "pointerUp", { clientX: 350, clientY: 260 });
    expect(stage).toHaveAttribute("data-pan-x", "0");
    expect(stage).toHaveAttribute("data-pan-y", "0");
    expect(stage).toHaveAttribute("data-dragging", "false");

    // Zoom to 2x (128x128 inside 1000x600 stage): still fits completely, so pan stays disabled.
    await user.click(screen.getByRole("button", { name: "Aumentar zoom" }));
    await user.click(screen.getByRole("button", { name: "Aumentar zoom" }));
    expect(stage).toHaveAttribute("data-zoom", "2");
    expect(stage).toHaveAttribute("data-can-pan", "false");

    dispatchPointer(stage, "pointerDown", { clientX: 200, clientY: 200 });
    dispatchPointer(stage, "pointerMove", { clientX: 350, clientY: 260 });
    dispatchPointer(stage, "pointerUp", { clientX: 350, clientY: 260 });
    expect(stage).toHaveAttribute("data-pan-x", "0");
    expect(stage).toHaveAttribute("data-pan-y", "0");
  });

  it("pans a zoomed overflowing image clamped to bounds and resets on fit", async () => {
    const user = userEvent.setup();
    // Base fit is 1000x500 in 1000x600 stage; at 2x rendered is 2000x1000 -> bounds (500, 200).
    const { stage } = setupFittedImage({ width: 2000, height: 1000 });
    await user.click(screen.getByRole("button", { name: "Aumentar zoom" }));
    await user.click(screen.getByRole("button", { name: "Aumentar zoom" }));
    expect(stage).toHaveAttribute("data-can-pan", "true");

    dispatchPointer(stage, "pointerDown", { clientX: 500, clientY: 300 });
    expect(stage).toHaveAttribute("data-dragging", "true");
    dispatchPointer(stage, "pointerMove", { clientX: 1500, clientY: -400 });
    expect(stage).toHaveAttribute("data-pan-x", "500");
    expect(stage).toHaveAttribute("data-pan-y", "-200");
    dispatchPointer(stage, "pointerCancel", { clientX: 1500, clientY: -400 });
    expect(stage).toHaveAttribute("data-dragging", "false");

    await user.click(screen.getByRole("button", { name: "Ajustar à tela" }));
    expect(stage).toHaveAttribute("data-pan-x", "0");
    expect(stage).toHaveAttribute("data-pan-y", "0");
  });

  it("toggles quick zoom on double-click and ignores double-clicks on toolbar buttons", () => {
    const { stage } = setupFittedImage({ width: 2000, height: 1000 });

    fireEvent.doubleClick(screen.getByRole("button", { name: "Aumentar zoom" }));
    expect(stage).toHaveAttribute("data-zoom", "1");

    fireEvent.doubleClick(stage);
    expect(stage).toHaveAttribute("data-zoom", "2");

    fireEvent.doubleClick(stage);
    expect(stage).toHaveAttribute("data-zoom", "1");
  });

  it("supports keyboard shortcuts (+, =, -, 0) and ignores modifier combos and editable fields", () => {
    const { stage } = setupFittedImage({ width: 2000, height: 1000 });
    const input = document.createElement("input");
    document.body.appendChild(input);

    fireEvent.keyDown(window, { key: "+", ctrlKey: true });
    expect(stage).toHaveAttribute("data-zoom", "1");

    fireEvent.keyDown(input, { key: "+" });
    expect(stage).toHaveAttribute("data-zoom", "1");

    fireEvent.keyDown(window, { key: "+" });
    expect(stage).toHaveAttribute("data-zoom", "1.5");
    fireEvent.keyDown(window, { key: "=" });
    expect(stage).toHaveAttribute("data-zoom", "2");
    fireEvent.keyDown(window, { key: "-" });
    expect(stage).toHaveAttribute("data-zoom", "1.5");
    fireEvent.keyDown(window, { key: "0" });
    expect(stage).toHaveAttribute("data-zoom", "1");

    input.remove();
  });

  it("only navigates on deliberate single-finger horizontal swipes at fit", () => {
    const onSwipe = vi.fn();
    render(<ImageRenderer src="blob:photo" alt="photo" onSwipe={onSwipe} />);
    const stage = screen.getByTestId("attachment-image-renderer");
    const start = { pointerType: "touch", clientX: 200, clientY: 200 };
    const end = { ...start, clientX: 100 };
    for (const point of [{ clientX: 145 }, { clientY: 100 }, { clientX: 110, clientY: 140 }]) {
      dispatchPointer(stage, "pointerDown", start);
      dispatchPointer(stage, "pointerUp", { ...start, ...point });
    }
    dispatchPointer(stage, "pointerDown", start);
    dispatchPointer(stage, "pointerCancel", end);
    dispatchPointer(stage, "pointerDown", start);
    dispatchPointer(stage, "pointerDown", { ...end, pointerId: 2 });
    dispatchPointer(stage, "pointerUp", { ...start, pointerId: 2 });
    dispatchPointer(stage, "pointerUp", end);
    expect(onSwipe).not.toHaveBeenCalled();
    dispatchPointer(stage, "pointerDown", start);
    dispatchPointer(stage, "pointerUp", { ...end, clientX: 144 });
    dispatchPointer(stage, "pointerDown", end);
    dispatchPointer(stage, "pointerUp", start);
    expect(onSwipe.mock.calls).toEqual([[1], [-1]]);
    fireEvent.click(screen.getByRole("button", { name: "Aumentar zoom" }));
    dispatchPointer(stage, "pointerDown", start);
    dispatchPointer(stage, "pointerUp", end);
    expect(onSwipe).toHaveBeenCalledTimes(2);
  });

  it("supports touch pinch-to-zoom and touch double-tap toggle", () => {
    vi.useFakeTimers();
    const { stage } = setupFittedImage({ width: 2000, height: 1000 });

    // Pinch from 100px to 250px -> zoom 2.5x.
    dispatchPointer(stage, "pointerDown", {
      pointerId: 1,
      clientX: 400,
      clientY: 300,
      pointerType: "touch",
    });
    dispatchPointer(stage, "pointerDown", {
      pointerId: 2,
      clientX: 500,
      clientY: 300,
      pointerType: "touch",
    });
    dispatchPointer(stage, "pointerMove", {
      pointerId: 2,
      clientX: 650,
      clientY: 300,
      pointerType: "touch",
    });
    expect(stage).toHaveAttribute("data-zoom", "2.5");
    dispatchPointer(stage, "pointerUp", {
      pointerId: 1,
      clientX: 400,
      clientY: 300,
      pointerType: "touch",
    });
    dispatchPointer(stage, "pointerUp", {
      pointerId: 2,
      clientX: 650,
      clientY: 300,
      pointerType: "touch",
    });

    // Touch double-tap resets from 2.5x back to fit; synthetic dblclick right after is suppressed.
    vi.setSystemTime(1000);
    dispatchPointer(stage, "pointerDown", {
      pointerId: 3,
      clientX: 500,
      clientY: 300,
      pointerType: "touch",
    });
    dispatchPointer(stage, "pointerUp", {
      pointerId: 3,
      clientX: 500,
      clientY: 300,
      pointerType: "touch",
    });
    vi.setSystemTime(1150);
    dispatchPointer(stage, "pointerDown", {
      pointerId: 4,
      clientX: 504,
      clientY: 302,
      pointerType: "touch",
    });
    dispatchPointer(stage, "pointerUp", {
      pointerId: 4,
      clientX: 504,
      clientY: 302,
      pointerType: "touch",
    });
    expect(stage).toHaveAttribute("data-zoom", "1");

    fireEvent.doubleClick(stage);
    expect(stage).toHaveAttribute("data-zoom", "1");

    vi.useRealTimers();
  });

  it("resets zoom when resetKey changes and preserves zoom when src upgrades under same resetKey", async () => {
    const user = userEvent.setup();
    const { rerender, stage } = setupFittedImage({ width: 2000, height: 1000 }, undefined, "att-1");

    await user.click(screen.getByRole("button", { name: "Aumentar zoom" }));
    expect(stage).toHaveAttribute("data-zoom", "1.5");

    rerender(<ImageRenderer src="blob:original" alt="photo.png" resetKey="att-1" />);
    expect(stage).toHaveAttribute("data-zoom", "1.5");

    rerender(<ImageRenderer src="blob:other" alt="other.png" resetKey="att-2" />);
    expect(stage).toHaveAttribute("data-zoom", "1");
    expect(stage).toHaveAttribute("data-fit-mode", "fit");
  });
});
