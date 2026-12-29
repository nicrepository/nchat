import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useOutletContext } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import CallSessionProvider from "../calls/CallSessionProvider";
import AppShell from "../chat/AppShell";
import ChatPlaceholder from "../chat/ChatPlaceholder";
import ChatShell from "../chat/ChatShell";
import { fetchSidebarData } from "../chat/chatApi";
import { _resetChatSocket } from "../chat/chatSocket";
import { clearTokens, setTokens } from "../lib/authSession";
import { setRedesign } from "./appearance";

vi.mock("../chat/chatApi", async (importActual) => ({
  ...(await importActual<typeof import("../chat/chatApi")>()),
  fetchSidebarData: vi.fn(),
}));
vi.mock("../chat/useChatWebSocket", () => ({ useChatWebSocket: vi.fn() }));

const sidebar = {
  currentUserId: "00000000-0000-4000-8000-0000000006a0",
  workspaceId: "workspace-1",
  channels: [],
  dms: [],
  categories: [],
};

class SilentWebSocket {
  static readonly OPEN = 1;
  send() {}
  close() {}
}

beforeEach(() => {
  vi.stubGlobal("WebSocket", SilentWebSocket);
  _resetChatSocket(() => 0);
  setTokens("test-token");
  setRedesign(true);
});

afterEach(() => {
  setRedesign(false);
  clearTokens();
  _resetChatSocket();
  vi.unstubAllGlobals();
});

function renderHome() {
  render(
    <MemoryRouter initialEntries={["/chat"]}>
      <Routes>
        <Route element={<AppShell />}>
          <Route
            path="/chat"
            element={
              <CallSessionProvider>
                <ChatShell />
              </CallSessionProvider>
            }
          >
            <Route index element={<ChatPlaceholder />} />
          </Route>
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

const start = () =>
  screen
    .getAllByRole("button", { name: "Nova conversa" })
    .find((button) => button.closest("[data-testid=chat-placeholder]"))!;

it("starts a conversation from the empty home", async () => {
  vi.mocked(fetchSidebarData).mockResolvedValue(sidebar);
  const user = userEvent.setup();
  renderHome();
  expect(await screen.findByText("Comece uma conversa")).toBeVisible();
  await waitFor(() => expect(start()).toBeEnabled());
  await user.click(start());
  expect(await screen.findByRole("dialog", { name: "Nova conversa" })).toBeInTheDocument();
});

it("offers nothing to press while the list has not answered", async () => {
  vi.mocked(fetchSidebarData).mockRejectedValue(new Error("down"));
  renderHome();
  await screen.findByText("Comece uma conversa");
  expect(start()).toBeDisabled();
});

it("skips to the content, which is focusable only for that", async () => {
  vi.mocked(fetchSidebarData).mockResolvedValue(sidebar);
  const user = userEvent.setup();
  renderHome();
  const main = screen.getByRole("main");
  expect(main).not.toHaveAttribute("tabindex");
  await user.click(screen.getByRole("button", { name: "Ir para o conteúdo" }));
  expect(main).toHaveFocus();
  await user.tab();
  expect(main).not.toHaveFocus();
  // Left behind, it would take the focus from any tap on plain text.
  expect(main).not.toHaveAttribute("tabindex");
});

/** What a conversation is to the shell: something with a Back. */
function Conversation() {
  const { goBack } = useOutletContext<{ goBack: () => boolean }>();
  return <button onClick={() => goBack()}>Voltar</button>;
}

it("on a phone, goes from the conversation back to the list, which is a screen", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("max-width"),
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  vi.mocked(fetchSidebarData).mockResolvedValue(sidebar);
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={["/chat/channel/1"]}>
      <Routes>
        <Route element={<AppShell />}>
          <Route path="/chat" element={null} />
          <Route path="/chat/channel/:id" element={<Conversation />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
  await waitFor(() => expect(fetchSidebarData).toHaveBeenCalled());
  expect(screen.queryByTestId("phone-tabs")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Voltar" }));
  const list = await screen.findByRole("link", { name: "Conversas" });
  await waitFor(() => expect(list).toHaveFocus());
  expect(list).toHaveAttribute("aria-current", "page");
  // Nothing is under it to go back to: Escape does not close it.
  await user.keyboard("{Escape}");
  expect(screen.getByRole("main", { hidden: true })).toHaveAttribute("inert");
});
