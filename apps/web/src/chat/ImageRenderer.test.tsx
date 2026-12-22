import { act, fireEvent, render, screen } from "@testing-library/react";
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
