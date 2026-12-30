import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Outlet, Route, Routes, useNavigate } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FavoriteFilter } from "../chat/chatApi";
import type { FavoriteItem } from "../chat/chatTypes";
import { setRedesign } from "./appearance";
import {
  favoriteFilterOf,
  readFavoriteSearch,
  wholeList,
  withFavoriteSearch,
} from "./favoriteSearch";

const fetchFavorites =
  vi.fn<
    (
      cursor?: string,
      signal?: AbortSignal,
      filter?: FavoriteFilter,
    ) => Promise<{ favorites: FavoriteItem[]; nextCursor: string }>
  >();
vi.mock("../chat/chatApi", () => ({
  fetchFavorites: (...args: Parameters<typeof fetchFavorites>) => fetchFavorites(...args),
  favoriteMessage: vi.fn(),
  unfavoriteMessage: vi.fn(),
}));

import FavoritesPage from "../chat/FavoritesPage";

const kept = (bodyText: string): FavoriteItem => ({
  message: {
    id: bodyText,
    senderId: "u2",
    senderDisplayName: "Ana Prado",
    senderEmail: "",
    kind: "user",
    bodyText,
    bodyFormat: "v3",
    isRemoved: false,
    status: "active",
    createdAt: "2026-01-05T09:00:00Z",
    updatedAt: "2026-01-05T09:00:00Z",
    isEdited: false,
    editCount: 0,
    reactions: [],
    isFavorited: true,
    isForwarded: false,
  },
  channelId: "c1",
  dmConversationId: "",
  favoritedAt: "2026-01-06T09:00:00Z",
});

function Conversation() {
  const navigate = useNavigate();
  return <button onClick={() => navigate(-1)}>Voltar da conversa</button>;
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/chat/favorites"]}>
      <Routes>
        <Route element={<Outlet context={{ sessionIdentity: "u1:w1" }} />}>
          <Route path="/chat/favorites" element={<FavoritesPage />} />
          <Route path="/chat/channel/:id" element={<Conversation />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

const filters = () => fetchFavorites.mock.calls.map(([, , filter]) => filter);
const field = () => screen.getByRole("searchbox", { name: "Buscar nos favoritos" });

beforeEach(() => {
  fetchFavorites.mockReset();
  fetchFavorites.mockImplementation((cursor, _signal, filter) =>
    Promise.resolve({
      favorites:
        filter?.query === "nada"
          ? []
          : [kept(cursor ? "segunda página" : (filter?.query ?? "tudo"))],
      nextCursor: !cursor && filter?.query === "orçamento" ? "c2" : "",
    }),
  );
  setRedesign(true);
});
afterEach(() => act(() => setRedesign(false)));

describe("searching the favorites (issue #1398)", () => {
  it("asks once for what was typed, and pages within it", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("tudo");
    await user.type(field(), "  orçamento");
    await screen.findByText("orçamento");
    expect(filters()).toEqual([undefined, { query: "orçamento" }]);
    expect(field()).toHaveFocus();

    await user.click(screen.getByRole("button", { name: "Carregar mais" }));
    await screen.findByText("segunda página");
    expect(fetchFavorites).toHaveBeenLastCalledWith("c2", expect.any(AbortSignal), {
      query: "orçamento",
    });
  });

  it("applies a filter at once, along with the text", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("radio", { name: "Com anexo" }));
    await user.click(screen.getByRole("radio", { name: "Diretas e grupos" }));
    await user.type(field(), "ana");
    await waitFor(() => expect(filters().at(-1)).toEqual({ kind: "dm", query: "ana" }));
    expect(filters()).toContainEqual({ hasAttachment: true });
    await user.click(screen.getByRole("button", { name: "Limpar busca" }));
    expect(filters().at(-1)).toEqual({ kind: "dm" });
    expect(field()).toHaveFocus();
  });

  it("tells nothing found from nothing kept, and leads back to the whole list", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.type(await screen.findByRole("searchbox"), "nada");
    expect(await screen.findByTestId("chat-favorites-no-match")).toBeVisible();
    expect(screen.queryByTestId("chat-favorites-empty")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Limpar busca e filtros" }));
    await screen.findByText("tudo");
    expect(field()).toHaveValue("");
    expect(field()).toHaveFocus();
  });

  it("is as it was left when the reader comes back from a message", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("radio", { name: "Canais" }));
    await user.type(field(), "orçamento");
    await screen.findByText("orçamento");
    await user.click(screen.getByRole("link", { name: "Abrir na conversa" }));
    fetchFavorites.mockClear();
    await user.click(screen.getByRole("button", { name: "Voltar da conversa" }));
    await screen.findByText("orçamento");
    expect(filters()).toEqual([{ kind: "channel", query: "orçamento" }]);
    expect(field()).toHaveValue("orçamento");
    expect(screen.getByRole("radio", { name: "Canais" })).toBeChecked();
  });

  it("does not exist in the current look", async () => {
    setRedesign(false);
    renderPage();
    await screen.findByText("tudo");
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(filters()).toEqual([undefined]);
  });
});

describe("what is kept of a search", () => {
  const search = { text: "ana", view: "dms" } as const;

  it("belongs to who made it", () => {
    const state = withFavoriteSearch({ other: 1 }, search, "u1:w1");
    expect(state).toMatchObject({ other: 1 });
    expect(readFavoriteSearch(state, "u1:w1")).toEqual(search);
    expect(readFavoriteSearch(state, "u2:w1")).toEqual(wholeList);
  });

  it.each([null, undefined, "text", {}, { favoriteSearch: 1 }])("ignores %o", (state) => {
    expect(readFavoriteSearch(state, "u1:w1")).toEqual(wholeList);
  });

  it("ignores a view that does not exist and bounds the text", () => {
    const saved = (view: string, text: unknown) => ({
      favoriteSearch: { view, text, owner: "u1:w1" },
    });
    expect(readFavoriteSearch(saved("secret", "a"), "u1:w1")).toEqual(wholeList);
    expect(readFavoriteSearch(saved("all", 1), "u1:w1")).toEqual(wholeList);
    expect(readFavoriteSearch(saved("all", "a".repeat(200)), "u1:w1").text).toHaveLength(100);
  });

  it("asks for nothing special when nothing was asked", () => {
    expect(favoriteFilterOf({ text: "   ", view: "all" })).toBeUndefined();
    expect(favoriteFilterOf({ text: "", view: "channels" })).toEqual({ kind: "channel" });
  });
});
