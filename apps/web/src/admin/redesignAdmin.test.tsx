import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { clearTokens, setTokens } from "../lib/authSession";
import { setRedesign } from "../redesign/appearance";
import AdminUsersPage from "./AdminUsersPage";

const { listAdminUsers } = vi.hoisted(() => ({ listAdminUsers: vi.fn() }));
vi.mock("./adminUsersApi", async () => ({
  ...(await vi.importActual<typeof import("./adminUsersApi")>("./adminUsersApi")),
  listAdminUsers,
}));

beforeEach(() => {
  setTokens("at");
  setRedesign(true);
  listAdminUsers.mockResolvedValue({
    users: ["active", "suspended", "pending"].map((status, index) => ({
      id: `u${index}`,
      displayName: `Pessoa ${index}`,
      email: `p${index}@example.test`,
      status,
      authSource: "local",
      createdAt: "2026-01-05T09:00:00Z",
      role: "user",
    })),
    nextCursor: null,
    hasMore: false,
  });
});
afterEach(() => {
  cleanup();
  setRedesign(false);
  clearTokens();
});

const page = () =>
  render(
    <MemoryRouter>
      <AdminUsersPage />
    </MemoryRouter>,
  );

it("says each person's state with an icon and a word", async () => {
  page();
  for (const [name, icon, word] of [
    ["Pessoa 0", "check", "Ativo"],
    ["Pessoa 1", "block", "Suspenso"],
    ["Pessoa 2", "help", "pending"],
  ]) {
    const row = (await screen.findByText(name)).closest("tr")!;
    const badge = within(row).getByText(word);
    expect(within(badge).getByText(icon)).toHaveAttribute("aria-hidden", "true");
  }
});

it("only offers ways that lead somewhere, and names no invented person", async () => {
  page();
  await screen.findByText("Pessoa 0");
  const sidebar = screen.getByTestId("admin-sidebar");
  expect(
    within(sidebar)
      .getAllByRole("link")
      .map((link) => link.getAttribute("href")),
  ).toEqual(["/chat", "/notifications"]);
  expect(sidebar).not.toHaveTextContent(/workspace/i);
  expect(screen.queryByText("AN")).not.toBeInTheDocument();
  // The phone hides the sidebar: the bar has its own way back.
  expect(
    within(screen.getByTestId("admin-topnav")).getByRole("link", { name: "Voltar às conversas" }),
  ).toHaveAttribute("href", "/chat");
});
