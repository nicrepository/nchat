import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "../lib/api";
import { setRedesign } from "../redesign/appearance";
import { MAX_GROUP_MEMBERS } from "./dmGroupForm";
import NewConversationDialog from "./NewConversationDialog";

const api = vi.hoisted(() => ({
  searchDMCandidates: vi.fn(),
  getOrCreateDirectDM: vi.fn(),
  createGroupDM: vi.fn(),
  createChannel: vi.fn(),
  createChannelCategory: vi.fn(),
}));
vi.mock("./chatApi", () => api);
// The picker has its own suite; here it only hands an emoji back.
vi.mock("./emoji/EmojiPicker", () => ({
  default: ({ onSelect }: { onSelect: (emoji: string) => void }) => (
    <button type="button" onClick={() => onSelect("🎉")}>
      🎉
    </button>
  ),
}));

const people = ["Ana", "Bia", "Caio"].map((displayName) => ({
  userId: displayName.toLowerCase(),
  displayName,
}));

function open() {
  const props = {
    currentUserId: "me",
    workspaceId: "workspace",
    categories: [],
    onClose: vi.fn(),
    onOpened: vi.fn(),
    onChannelCreated: vi.fn(),
  };
  render(<NewConversationDialog {...props} />);
  return props;
}

async function search(value = "an") {
  fireEvent.change(screen.getByRole("searchbox", { name: "Pesquisar pessoa" }), {
    target: { value },
  });
  await act(async () => {
    vi.advanceTimersByTime(150);
    await Promise.resolve();
  });
}

const found = () => screen.getByRole("list", { name: "Pessoas encontradas" });
const pick = (name: string) => fireEvent.click(within(found()).getByRole("button", { name }));
const press = async (name: string) => {
  await act(async () => fireEvent.click(screen.getByRole("button", { name })));
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  api.searchDMCandidates.mockResolvedValue(people);
  api.getOrCreateDirectDM.mockResolvedValue({ conversationId: "dm-1", created: true });
  api.createGroupDM.mockResolvedValue("group-1");
  setRedesign(true);
});
afterEach(() => {
  setRedesign(false);
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("Nova conversa in the redesign", () => {
  it("opens with people in it, before anything is typed (issue #1431)", async () => {
    open();
    await act(async () => {
      vi.advanceTimersByTime(150);
      await Promise.resolve();
    });
    expect(api.searchDMCandidates).toHaveBeenCalledExactlyOnceWith("", expect.any(AbortSignal));
    expect(within(found()).getAllByRole("button")).toHaveLength(people.length);

    await search("bi");
    expect(api.searchDMCandidates).toHaveBeenLastCalledWith("bi", expect.any(AbortSignal));
    await search("");
    expect(api.searchDMCandidates).toHaveBeenLastCalledWith("", expect.any(AbortSignal));
  });

  it("opens the direct conversation with one person", async () => {
    const { onOpened } = open();
    expect(screen.getAllByRole("radio").map((radio) => radio.getAttribute("value"))).toEqual([
      "direct",
      "channel",
    ]);
    expect(screen.getByRole("button", { name: "Conversar" })).toBeDisabled();
    await search();
    pick("Ana");
    expect(screen.queryByLabelText("Nome do grupo (opcional)")).not.toBeInTheDocument();
    await press("Conversar");
    expect(api.getOrCreateDirectDM).toHaveBeenCalledWith("ana", expect.any(AbortSignal));
    expect(api.createGroupDM).not.toHaveBeenCalled();
    expect(onOpened).toHaveBeenCalledWith("dm-1");
  });

  it("creates the group with two, its name and its emoji, on the same screen", async () => {
    const { onOpened } = open();
    await search();
    pick("Ana");
    pick("Caio");
    fireEvent.change(screen.getByLabelText("Nome do grupo (opcional)"), {
      target: { value: "Plantão" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Imagem do grupo" }));
    fireEvent.click(screen.getByRole("radio", { name: "Emoji" }));
    // An emoji was asked for and not chosen yet.
    expect(screen.getByRole("button", { name: "Criar grupo" })).toBeDisabled();
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    fireEvent.click(screen.getByRole("button", { name: "🎉" }));
    await press("Criar grupo");
    expect(api.createGroupDM).toHaveBeenCalledWith(
      ["ana", "caio"],
      "Plantão",
      "🎉",
      expect.any(AbortSignal),
    );
    expect(api.getOrCreateDirectDM).not.toHaveBeenCalled();
    expect(onOpened).toHaveBeenCalledWith("group-1");
  });

  it("goes back to a direct conversation when the second person leaves", async () => {
    open();
    await search();
    pick("Ana");
    pick("Bia");
    fireEvent.click(screen.getByRole("button", { name: "Remover Bia" }));
    expect(screen.getByRole("button", { name: "Conversar" })).toBeEnabled();
    pick("Ana");
    expect(screen.getByRole("button", { name: "Conversar" })).toBeDisabled();
  });

  it("stops at the limit of a group", async () => {
    api.searchDMCandidates.mockResolvedValue(
      Array.from({ length: MAX_GROUP_MEMBERS + 1 }, (_, index) => ({
        userId: `p${index}`,
        displayName: `Pessoa ${index}`,
      })),
    );
    open();
    await search();
    const rows = [...found().querySelectorAll("button")];
    for (const row of rows.slice(0, MAX_GROUP_MEMBERS)) fireEvent.click(row);
    expect(rows[MAX_GROUP_MEMBERS]).toBeDisabled();
    expect(rows[0]).toBeEnabled();
    expect(screen.getByText(/Limite de 49 pessoas/)).toBeInTheDocument();
  });

  it("keeps the choice and says what to do when it is refused", async () => {
    api.createGroupDM.mockRejectedValue(new ApiRequestError(429, "refused", "private detail"));
    const { onOpened } = open();
    await search();
    pick("Ana");
    pick("Bia");
    await press("Criar grupo");
    expect(screen.getByRole("alert")).not.toHaveTextContent("private detail");
    expect(screen.getByRole("button", { name: "Criar grupo" })).toBeEnabled();
    expect(onOpened).not.toHaveBeenCalled();
  });

  it("keeps the people chosen while Canal is looked at", async () => {
    open();
    await search();
    pick("Ana");
    fireEvent.click(screen.getByRole("radio", { name: "Canal" }));
    fireEvent.click(screen.getByRole("radio", { name: "Pessoas" }));
    expect(screen.getByRole("button", { name: "Remover Ana" })).toBeInTheDocument();
  });

  it("creates a channel by its name alone, with the rest folded", async () => {
    api.createChannel.mockResolvedValue({ id: "ch", name: "x" });
    open();
    fireEvent.click(screen.getByRole("radio", { name: "Canal" }));
    fireEvent.change(screen.getByLabelText("Nome do canal"), {
      target: { value: "Lançamento do app" },
    });
    expect(screen.getByText("Endereço: #lancamento-do-app")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Privado" })).toHaveAccessibleDescription(
      "Só quem você adicionar",
    );
    fireEvent.click(screen.getByRole("button", { name: "Alterar categoria" }));
    expect(screen.getByLabelText(/Categoria/)).toBeInTheDocument();
    await press("Criar canal");
    expect(api.createChannel.mock.calls[0][0]).toMatchObject({
      slug: "lancamento-do-app",
      displayName: "Lançamento do app",
      type: "public",
    });
  });

  it("shows the address by itself when the name has none to give", () => {
    open();
    fireEvent.click(screen.getByRole("radio", { name: "Canal" }));
    fireEvent.change(screen.getByLabelText("Nome do canal"), { target: { value: "🎉" } });
    expect(document.getElementById("new-channel-slug")).toBeInTheDocument();
  });
});
