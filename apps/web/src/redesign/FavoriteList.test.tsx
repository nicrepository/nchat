import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FavoriteItem } from "../chat/chatTypes";
import FavoritesPage from "../chat/FavoritesPage";
import { setRedesign } from "./appearance";

const api = vi.hoisted(() => ({
  fetchFavorites: vi.fn(),
  favoriteMessage: vi.fn(),
  unfavoriteMessage: vi.fn(),
}));
vi.mock("../chat/chatApi", () => api);

const favorite = (
  id: string,
  message: Partial<FavoriteItem["message"]> = {},
  where: Partial<FavoriteItem> = { channelId: "ch" },
): FavoriteItem => ({
  message: {
    id,
    senderId: "ana",
    senderDisplayName: `Autor ${id}`,
    senderEmail: "",
    kind: "user",
    bodyText: `texto ${id}`,
    bodyFormat: "v2",
    isRemoved: false,
    status: "active",
    createdAt: "2025-01-15T10:00:00Z",
    updatedAt: "2025-01-15T10:00:00Z",
    isEdited: false,
    editCount: 0,
    reactions: [],
    isFavorited: true,
    isForwarded: false,
    ...message,
  },
  channelId: "",
  dmConversationId: "",
  favoritedAt: "2025-02-01T12:00:00Z",
  ...where,
});

const context = {
  sessionIdentity: "u:w",
  workspaceId: "w",
  channels: [{ id: "ch", name: "infra", type: "private" }],
  dms: [
    { id: "group", type: "group", name: "Plantão" },
    { id: "dm", type: "1:1", name: "Ana" },
  ],
};

async function open(...favorites: FavoriteItem[]) {
  api.fetchFavorites.mockResolvedValue({ favorites, nextCursor: "" });
  render(
    <MemoryRouter initialEntries={["/chat/favorites"]}>
      <Routes>
        <Route element={<Outlet context={context} />}>
          <Route path="/chat/favorites" element={<FavoritesPage />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
  return screen.findAllByTestId("favorite-item");
}

const ids = () =>
  screen.getAllByTestId("favorite-item").map((row) => row.getAttribute("data-favorite-id"));
const remove = (row: HTMLElement) =>
  userEvent.click(within(row).getByRole("button", { name: "Remover dos favoritos" }));

beforeEach(() => {
  vi.resetAllMocks();
  api.unfavoriteMessage.mockResolvedValue(undefined);
  api.favoriteMessage.mockResolvedValue(undefined);
  setRedesign(true);
});
afterEach(() => setRedesign(false));

describe("favorites in the redesign", () => {
  it("names where each one came from and opens its message", async () => {
    const rows = await open(
      favorite("m1"),
      favorite("m2", {}, { dmConversationId: "group" }),
      favorite("m3", {}, { dmConversationId: "dm" }),
      favorite("m4", {}, { channelId: "left" }),
      favorite("m5", {}, {}),
    );
    const said = ["infra", "Plantão", "Conversa direta", "Canal"];
    said.forEach((name, index) => expect(within(rows[index]).getByText(name)).toBeInTheDocument());
    const links = screen.getAllByRole("link", { name: "Abrir na conversa" });
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/chat/channel/ch?message=m1",
      "/chat/dm/group?message=m2",
      "/chat/dm/dm?message=m3",
      "/chat/channel/left?message=m4",
    ]);
    expect(links[0]).toHaveAccessibleDescription("Autor m1");
  });

  it("shows the file kept, and points to the conversation when there is nothing to show", async () => {
    const file = {
      id: "f",
      filename: "contrato.pdf",
      contentType: "application/pdf",
      size: 2048,
      status: "clean",
      previewStatus: "unsupported",
      createdAt: "",
    } as const;
    const rows = await open(
      favorite("m1", { bodyText: "", attachments: [file] }),
      favorite("m2", { bodyText: "" }),
    );
    expect(within(rows[0]).getByRole("list", { name: "Anexos" })).toHaveTextContent(
      /contrato.pdf.*PDF, 2/,
    );
    expect(rows[1]).toHaveTextContent("Sem texto. Abra na conversa");
  });

  it("removes, moves the focus to the notice and undoes from the keyboard", async () => {
    const rows = await open(favorite("m1"), favorite("m2"));
    await remove(rows[1]);
    const notice = await screen.findByText("Removido dos favoritos");
    expect(notice).toHaveFocus();
    expect(ids()).toEqual(["m1"]);

    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Desfazer" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(ids()).toEqual(["m2", "m1"]));
    expect(api.favoriteMessage).toHaveBeenCalledExactlyOnceWith("m2");
    // Kept again now, so it is among the ones of today.
    expect(
      within(screen.getByRole("region", { name: "Guardados hoje" })).getByTestId("favorite-item"),
    ).toHaveAttribute("data-favorite-id", "m2");
    expect(screen.queryByText("Removido dos favoritos")).not.toBeInTheDocument();
    expect(screen.getByTestId("chat-favorites")).toHaveFocus();
  });

  it("asks once while undoing, and keeps the way back when it fails", async () => {
    let refuse!: (reason: Error) => void;
    api.favoriteMessage.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
    const rows = await open(favorite("m1"));
    await remove(rows[0]);
    const undo = await screen.findByRole("button", { name: "Desfazer" });
    await userEvent.dblClick(undo);
    expect(api.favoriteMessage).toHaveBeenCalledOnce();
    refuse(new Error("private"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Não foi possível desfazer");
    await userEvent.click(undo);
    await waitFor(() => expect(ids()).toEqual(["m1"]));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps the notice of what was removed while an undo was on its way", async () => {
    let finish!: () => void;
    api.favoriteMessage.mockReturnValueOnce(new Promise<void>((done) => (finish = done)));
    const rows = await open(favorite("m1"), favorite("m2"));
    await remove(rows[0]);
    await userEvent.click(await screen.findByRole("button", { name: "Desfazer" }));
    await remove(rows[1]);
    await waitFor(() => expect(screen.queryAllByTestId("favorite-item")).toHaveLength(0));
    finish();
    await waitFor(() => expect(ids()).toEqual(["m1"]));
    await userEvent.click(screen.getByRole("button", { name: "Desfazer" }));
    await waitFor(() => expect(ids()).toEqual(["m2", "m1"]));
  });

  it("offers no way back for a message that no longer exists", async () => {
    const [row] = await open(favorite("m1", { isRemoved: true, status: "deleted", bodyText: "" }));
    expect(row).toHaveTextContent("Mensagem removida.");
    expect(within(row).getByRole("link")).toHaveAttribute("href", "/chat/channel/ch");
    await remove(row);
    expect(await screen.findByText("Removido dos favoritos")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Desfazer" })).not.toBeInTheDocument();
    expect(screen.getByTestId("chat-favorites-empty")).toHaveTextContent("Nenhum favorito ainda");
  });

  it("says it is loading, that it failed, and tries again", async () => {
    api.fetchFavorites
      .mockRejectedValueOnce(new Error("private"))
      .mockResolvedValueOnce({ favorites: [favorite("m1")], nextCursor: "" });
    render(
      <MemoryRouter>
        <Routes>
          <Route element={<Outlet context={context} />}>
            <Route path="/" element={<FavoritesPage />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Carregando favoritos…");
    expect(await screen.findByRole("alert")).toHaveTextContent("Não foi possível carregar");
    await userEvent.click(screen.getByRole("button", { name: "Tentar novamente" }));
    expect(await screen.findByTestId("favorite-item")).toBeInTheDocument();
  });
});
