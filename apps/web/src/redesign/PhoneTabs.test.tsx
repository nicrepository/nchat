import { createRef } from "react";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, expect, it, vi } from "vitest";

import { useNotificationBadge } from "../notifications/notificationCenterStore";
import { PhoneTabs } from "./PhoneTabs";

vi.mock("../notifications/notificationCenterStore", async (importActual) => ({
  ...(await importActual<typeof import("../notifications/notificationCenterStore")>()),
  useNotificationBadge: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(useNotificationBadge).mockReturnValue({ unreadCount: 3, status: "ready" } as never);
});

function renderAt(path: string, listOpen = false) {
  const listRef = createRef<HTMLElement>();
  render(
    <MemoryRouter initialEntries={[path]}>
      <PhoneTabs listOpen={listOpen} listRef={listRef} />
      <Routes>
        <Route path="*" element={null} />
      </Routes>
    </MemoryRouter>,
  );
  return listRef;
}

const current = () => screen.getByRole("link", { current: "page" });

it.each([
  ["/chat", "Conversas"],
  ["/chat/search", "Conversas"],
  ["/chat/favorites", "Favoritos"],
  ["/notifications", /^Avisos/],
  ["/profile/security", "Perfil"],
])("says %s is in %s", (path, name) => {
  renderAt(path);
  expect(current()).toHaveAccessibleName(name);
});

it("leaves an open conversation alone, unless the list covers it", () => {
  renderAt("/chat/dm/1");
  expect(screen.queryByRole("navigation")).toBeNull();
});

it("starts on the list when it opens over a conversation", () => {
  const listRef = renderAt("/chat/channel/1", true);
  expect(current()).toHaveAccessibleName("Conversas");
  expect(listRef.current).toBe(current());
  expect(current()).toHaveFocus();
});

it("says how many notices are unread, in the number and in the name", async () => {
  renderAt("/chat");
  const notices = screen.getByRole("link", { name: /^Avisos.*3/ });
  expect(within(notices).getByText("3")).toBeInTheDocument();
  await userEvent.click(notices);
  expect(current()).toBe(notices);
});

it("shows no number when there is nothing unread", () => {
  vi.mocked(useNotificationBadge).mockReturnValue({ unreadCount: 0, status: "ready" } as never);
  renderAt("/chat");
  expect(screen.queryByText("0")).toBeNull();
});

it("steps aside while a field of the page has the keyboard", () => {
  render(
    <MemoryRouter initialEntries={["/chat"]}>
      <div className="chat-app">
        <input aria-label="Buscar" />
        <input type="checkbox" aria-label="Marcar" />
        <PhoneTabs listOpen={false} listRef={createRef()} />
      </div>
    </MemoryRouter>,
  );
  const bar = screen.getByTestId("phone-tabs");
  expect(bar).not.toHaveAttribute("data-typing");
  act(() => screen.getByRole("textbox").focus());
  expect(bar).toHaveAttribute("data-typing");
  act(() => screen.getByRole("checkbox").focus());
  expect(bar).not.toHaveAttribute("data-typing");
});
