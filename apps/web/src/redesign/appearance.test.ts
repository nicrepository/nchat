import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  getAppearance,
  setRedesign,
  setTheme,
  startAppearance,
  subscribeToAppearance,
} from "./appearance";

const root = document.documentElement;
let systemIsDark = false;
let notifySystem: () => void = () => undefined;
let stop: () => void = () => undefined;

function look() {
  return { ui: root.dataset.ui, theme: root.dataset.theme };
}

beforeEach(() => {
  localStorage.clear();
  systemIsDark = false;
  vi.stubGlobal("matchMedia", () => ({
    get matches() {
      return systemIsDark;
    },
    addEventListener: (_: string, listener: () => void) => (notifySystem = listener),
    removeEventListener: () => (notifySystem = () => undefined),
  }));
});

afterEach(() => {
  stop();
  setRedesign(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("appearance", () => {
  it("is the redesign for whoever never chose (issue #1392)", () => {
    stop = startAppearance();
    expect(look()).toEqual({ ui: "redesign", theme: "light" });
  });

  it("leaves the document untouched while the switch is off", () => {
    localStorage.setItem("nchat.appearance.redesign", "off");
    localStorage.setItem("nchat.appearance.theme", "dark");
    stop = startAppearance();
    expect(look()).toEqual({ ui: undefined, theme: undefined });
  });

  it("follows the system until a theme is chosen", () => {
    localStorage.setItem("nchat.appearance.redesign", "on");
    stop = startAppearance();
    expect(look()).toEqual({ ui: "redesign", theme: "light" });

    systemIsDark = true;
    notifySystem();
    expect(look().theme).toBe("dark");

    setTheme("light");
    notifySystem();
    expect(look().theme).toBe("light");
  });

  it("keeps the choice for the next load", () => {
    stop = startAppearance();
    setRedesign(true);
    setTheme("dark");
    stop();
    stop = startAppearance();
    expect(getAppearance()).toEqual({ redesign: true, theme: "dark" });
    expect(look()).toEqual({ ui: "redesign", theme: "dark" });
  });

  it("reads an unknown stored theme as system", () => {
    localStorage.setItem("nchat.appearance.redesign", "on");
    localStorage.setItem("nchat.appearance.theme", "sepia");
    stop = startAppearance();
    expect(getAppearance().theme).toBe("system");
  });

  it("follows a change made in another tab and ignores unrelated keys", () => {
    stop = startAppearance();
    const listener = vi.fn();
    const unsubscribe = subscribeToAppearance(listener);

    localStorage.setItem("nchat.appearance.redesign", "off");
    window.dispatchEvent(new StorageEvent("storage", { key: "something.else" }));
    expect(listener).not.toHaveBeenCalled();

    window.dispatchEvent(new StorageEvent("storage", { key: "nchat.appearance.redesign" }));
    expect(look().ui).toBeUndefined();

    localStorage.clear();
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(look().ui).toBe("redesign");
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("still applies the choice when the browser refuses storage", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    stop = startAppearance();
    setRedesign(true);
    setTheme("dark");
    expect(look()).toEqual({ ui: "redesign", theme: "dark" });
  });

  it("stops listening after teardown", () => {
    startAppearance()();
    localStorage.setItem("nchat.appearance.redesign", "off");
    window.dispatchEvent(new StorageEvent("storage", { key: "nchat.appearance.redesign" }));
    expect(look().ui).toBe("redesign");
  });
});
