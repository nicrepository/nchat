/**
 * Which look this browser uses: the redesign switch and its colour theme
 * (issue #1383).
 *
 * Local to the browser — no service stores a theme. The state lands on <html> as
 * `data-ui="redesign"` and `data-theme`, and every redesign rule is scoped by the
 * first one, so with the switch off the page is exactly the previous one.
 *
 * On for whoever never chose (issue #1392): only a stored "off" turns it off.
 *
 * public/appearance.js applies the same rules before the first paint.
 */
export type ThemePreference = "system" | "light" | "dark";

export interface Appearance {
  redesign: boolean;
  theme: ThemePreference;
}

const REDESIGN_KEY = "nchat.appearance.redesign";
const THEME_KEY = "nchat.appearance.theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

const listeners = new Set<() => void>();
let current: Appearance = { redesign: false, theme: "system" };

function readKey(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeKey(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Best-effort: a browser that refuses storage keeps the choice until reload.
  }
}

function readStored(): Appearance {
  const theme = readKey(THEME_KEY);
  return {
    redesign: readKey(REDESIGN_KEY) !== "off",
    theme: theme === "light" || theme === "dark" ? theme : "system",
  };
}

function resolveTheme(theme: ThemePreference): "light" | "dark" {
  if (theme !== "system") return theme;
  return window.matchMedia?.(DARK_QUERY).matches ? "dark" : "light";
}

function applyToDocument(): void {
  const { dataset } = document.documentElement;
  if (!current.redesign) {
    delete dataset.ui;
    delete dataset.theme;
    return;
  }
  dataset.ui = "redesign";
  dataset.theme = resolveTheme(current.theme);
}

function update(next: Appearance): void {
  current = next;
  applyToDocument();
  listeners.forEach((listener) => listener());
}

export function getAppearance(): Appearance {
  return current;
}

export function subscribeToAppearance(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setTheme(theme: ThemePreference): void {
  writeKey(THEME_KEY, theme);
  update({ ...current, theme });
}

export function setRedesign(redesign: boolean): void {
  writeKey(REDESIGN_KEY, redesign ? "on" : "off");
  update({ ...current, redesign });
}

/**
 * Reads the stored choice and keeps following it: another tab changing it, or the
 * system switching theme while the preference is "system". Returns the teardown.
 */
export function startAppearance(): () => void {
  update(readStored());

  const onStorage = (event: StorageEvent) => {
    // A null key is localStorage.clear().
    if (event.key === null || event.key === REDESIGN_KEY || event.key === THEME_KEY) {
      update(readStored());
    }
  };
  const systemTheme = window.matchMedia?.(DARK_QUERY);
  window.addEventListener("storage", onStorage);
  systemTheme?.addEventListener("change", applyToDocument);
  return () => {
    window.removeEventListener("storage", onStorage);
    systemTheme?.removeEventListener("change", applyToDocument);
  };
}
