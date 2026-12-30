import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { useCanvasMetrics } from "./useCanvasMetrics";

afterEach(() => vi.unstubAllGlobals());

it("keeps the page being read in place when room opens above it", () => {
  let resize = () => {};
  const disconnect = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {}
      disconnect = disconnect;
    },
  );
  const canvas = document.createElement("div");
  const scrollBy = vi.fn();
  Object.assign(canvas, { scrollBy });
  Object.defineProperty(canvas, "clientWidth", { value: 900 });
  canvas.style.padding = "20px";
  document.body.append(canvas);

  const { result, unmount } = renderHook(() => useCanvasMetrics(canvas));
  expect(result.current).toMatchObject({ contentWidth: 860, paddingTop: 20 });
  expect(scrollBy).not.toHaveBeenCalled();

  canvas.scrollTop = 500;
  canvas.style.paddingTop = "76px";
  act(resize);
  expect(result.current.paddingTop).toBe(76);
  expect(scrollBy).toHaveBeenCalledExactlyOnceWith({ top: 56, behavior: "instant" });

  // Same measures: nothing to do.
  act(resize);
  expect(scrollBy).toHaveBeenCalledTimes(1);
  unmount();
  expect(disconnect).toHaveBeenCalled();
  canvas.remove();
});
