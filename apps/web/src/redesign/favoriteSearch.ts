import type { FavoriteFilter } from "../chat/chatApi";

/** What the favorites are narrowed to (issue #1398), as the reader chose it. */
export type FavoriteView = "all" | "channels" | "dms" | "files";

export interface FavoriteSearch {
  text: string;
  view: FavoriteView;
}

export const favoriteViews: readonly { view: FavoriteView; label: string; icon: string }[] = [
  { view: "all", label: "Todos", icon: "star" },
  { view: "channels", label: "Canais", icon: "tag" },
  { view: "dms", label: "Diretas e grupos", icon: "chat_bubble" },
  { view: "files", label: "Com anexo", icon: "attach_file" },
];

export const wholeList: FavoriteSearch = { text: "", view: "all" };

/** The server's own bound (favorite_service.go). */
export const MAX_FAVORITE_SEARCH = 100;

const filterOfView: Record<FavoriteView, FavoriteFilter> = {
  all: {},
  channels: { kind: "channel" },
  dms: { kind: "dm" },
  files: { hasAttachment: true },
};

/** Undefined for the whole list: the request is then the one it always was. */
export function favoriteFilterOf({ text, view }: FavoriteSearch): FavoriteFilter | undefined {
  const query = text.trim();
  if (!query) return view === "all" ? undefined : filterOfView[view];
  return { ...filterOfView[view], query };
}

const STATE_KEY = "favoriteSearch";

/** Kept on the page's own history entry, like the global search: Back finds it, the URL never holds it. */
export function withFavoriteSearch(state: unknown, search: FavoriteSearch, owner: string) {
  const base = typeof state === "object" && state !== null ? state : {};
  return { ...base, [STATE_KEY]: { ...search, owner } };
}

/** Only what `owner` left there, and only when it is well formed. */
export function readFavoriteSearch(state: unknown, owner: string): FavoriteSearch {
  const saved = (state as Record<string, unknown> | null | undefined)?.[STATE_KEY];
  if (typeof saved !== "object" || saved === null) return wholeList;
  const { text, view, owner: savedBy } = saved as Record<string, unknown>;
  const known = favoriteViews.find((option) => option.view === view);
  if (savedBy !== owner || typeof text !== "string" || !known) return wholeList;
  return { text: text.slice(0, MAX_FAVORITE_SEARCH), view: known.view };
}
