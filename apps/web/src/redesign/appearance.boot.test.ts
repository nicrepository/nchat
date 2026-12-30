import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setRedesign, startAppearance } from "./appearance";

// public/appearance.js runs before the bundle and cannot import it, so the two
// implementations are held together here.
const bootSource = readFileSync("public/appearance.js", "utf8");
const root = document.documentElement;

function boot() {
  new Function(bootSource)();
}

function reset() {
  delete root.dataset.ui;
  delete root.dataset.theme;
}

function stubSystem(dark: boolean) {
  vi.stubGlobal("matchMedia", () => ({
    matches: dark,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
}

beforeEach(() => {
  localStorage.clear();
  reset();
  window.history.replaceState(null, "", "/chat");
  stubSystem(false);
});

afterEach(() => {
  setRedesign(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("appearance.js", () => {
  it("is asked for by a versioned address, past the copy a cache kept", () => {
    expect(readFileSync("index.html", "utf8")).toMatch(/src="\/appearance\.js\?v=\d+"/);
  });

  const themes = [null, "system", "light", "dark", "sepia"];
  const cases = [null, "on", "off"].flatMap((redesign) =>
    themes.flatMap((theme) => [true, false].map((dark) => ({ redesign, theme, dark }))),
  );

  it.each(cases)("agrees with appearance.ts for %o", ({ redesign, theme, dark }) => {
    stubSystem(dark);
    if (redesign) localStorage.setItem("nchat.appearance.redesign", redesign);
    if (theme) localStorage.setItem("nchat.appearance.theme", theme);

    boot();
    const first = { ...root.dataset };
    reset();
    const stop = startAppearance();
    expect({ ...root.dataset }).toEqual(first);
    stop();
  });

  it("turns the redesign on and off by address, keeping the rest of the address", () => {
    window.history.replaceState({ idx: 3 }, "", "/chat/channels/1?visual=novo&message=2#fim");
    boot();
    expect(root.dataset.ui).toBe("redesign");
    expect(localStorage.getItem("nchat.appearance.redesign")).toBe("on");
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(
      "/chat/channels/1?message=2#fim",
    );
    expect(window.history.state).toEqual({ idx: 3 });

    reset();
    window.history.replaceState(null, "", "/chat?visual=atual");
    boot();
    expect(root.dataset.ui).toBeUndefined();
    expect(localStorage.getItem("nchat.appearance.redesign")).toBe("off");
  });

  it("cleans an address whose path starts with two slashes", () => {
    window.history.replaceState(null, "", `${window.location.origin}//chat?visual=novo`);
    expect(boot).not.toThrow();
    expect(window.location.href).toBe(`${window.location.origin}//chat`);
    expect(root.dataset.ui).toBe("redesign");
  });

  it("ignores any other value of the parameter", () => {
    window.history.replaceState(null, "", "/chat?visual=%3Cscript%3E");
    boot();
    expect(root.dataset.ui).toBe("redesign");
    expect(localStorage.length).toBe(0);
    expect(window.location.search).toBe("?visual=%3Cscript%3E");
  });

  it("does not break the page when storage is refused", () => {
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new Error("denied");
    });
    expect(boot).not.toThrow();
    expect(root.dataset.ui).toBe("redesign");
    reset();
    window.history.replaceState(null, "", "/chat?visual=atual");
    expect(boot).not.toThrow();
    expect(root.dataset.ui).toBeUndefined();
  });
});
