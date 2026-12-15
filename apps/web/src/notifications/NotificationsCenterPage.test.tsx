import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { setTokens } from "../lib/authSession";

const { mockFetchItems, mockFetchSummary, mockMarkRead, mockMarkAllRead } = vi.hoisted(() => ({
  mockFetchItems: vi.fn(),
  mockFetchSummary: vi.fn(),
  mockMarkRead: vi.fn(),
  mockMarkAllRead: vi.fn(),
}));

vi.mock("./notificationCenterApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./notificationCenterApi")>();
  return {
    ...actual,
    fetchNotificationItems: (...args: unknown[]) => mockFetchItems(...args),
    fetchNotificationSummary: (...args: unknown[]) => mockFetchSummary(...args),
    markNotificationRead: (...args: unknown[]) => mockMarkRead(...args),
    markAllNotificationsRead: (...args: unknown[]) => mockMarkAllRead(...args),
  };
});

import { _resetNotificationCenterStore, setNotificationContext } from "./notificationCenterStore";
import NotificationsCenterPage from "./NotificationsCenterPage";

function TestShell({
  status = "ready",
  confirmingIdentity = false,
  retry = vi.fn(),
  goBack = vi.fn(),
}: {
  status?: "loading" | "ready" | "error";
  confirmingIdentity?: boolean;
  retry?: () => void;
  goBack?: () => void;
}) {
  const state =
    status === "ready"
      ? {
          status: "ready" as const,
          currentUserId: "user-1",
          workspaceId: "ws-1",
          channels: [],
          dms: [],
          categories: [],
        }
      : status === "error"
        ? { status: "error" as const, error: "failed" }
        : { status: "loading" as const };

  return <Outlet context={{ state, confirmingIdentity, retry, goBack }} />;
}

function renderCenter(shellProps?: Parameters<typeof TestShell>[0]) {
  return render(
    <MemoryRouter initialEntries={["/notifications"]}>
      <Routes>
        <Route element={<TestShell {...shellProps} />}>
          <Route path="/notifications" element={<NotificationsCenterPage />} />
          <Route path="/chat/channel/:id" element={<div data-testid="channel-dest">Canal</div>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe("NotificationsCenterPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetNotificationCenterStore();
    setTokens("token-1");
  });

  it("does not clear unread badge on open and allows marking individual or all notifications read", async () => {
    mockFetchSummary.mockResolvedValue({
      unreadCount: 2,
      byPriority: { high: 1, normal: 1, low: 0 },
    });
    mockFetchItems.mockResolvedValue({
      notifications: [
        {
          id: "n-1",
          kind: "mention",
          priority: "high",
          sourceType: "message",
          messageId: "m-1",
          channelId: "ch-1",
          occurredAt: "2026-01-10T10:00:00Z",
          readAt: null,
        },
        {
          id: "n-2",
          kind: "direct_message",
          priority: "normal",
          sourceType: "message",
          messageId: "m-2",
          dmConversationId: "dm-1",
          occurredAt: "2026-01-10T09:00:00Z",
          readAt: null,
        },
      ],
    });
    mockMarkRead.mockResolvedValue({
      unreadCount: 1,
      byPriority: { high: 0, normal: 1, low: 0 },
    });
    mockMarkAllRead.mockResolvedValue({
      markedCount: 1,
      summary: { unreadCount: 0, byPriority: { high: 0, normal: 0, low: 0 } },
    });

    setNotificationContext("user-1", "ws-1");
    renderCenter();

    expect(await screen.findByTestId("notification-item-n-1")).toBeInTheDocument();
    expect(mockMarkAllRead).not.toHaveBeenCalled();
    expect(screen.getByTestId("notifications-center-unread")).toHaveTextContent("2 não lidas");

    const user = userEvent.setup();
    const markButtons = screen.getAllByRole("button", { name: "Marcar como lida" });
    await user.click(markButtons[0]);

    await waitFor(() =>
      expect(screen.getByTestId("notifications-center-unread")).toHaveTextContent("1 não lida"),
    );

    await user.click(screen.getByRole("button", { name: "Marcar todas como lidas" }));
    await waitFor(() =>
      expect(screen.getByTestId("notifications-center-unread")).toHaveTextContent("0 não lidas"),
    );
  });

  it("renders empty state and supports error retry", async () => {
    mockFetchSummary.mockResolvedValue({
      unreadCount: 0,
      byPriority: { high: 0, normal: 0, low: 0 },
    });
    mockFetchItems
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValueOnce({ notifications: [] });

    setNotificationContext("user-1", "ws-1");
    renderCenter();

    expect(
      await screen.findByText("Não foi possível carregar as notificações."),
    ).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Tentar novamente" }));

    expect(await screen.findByTestId("notifications-center-empty")).toBeInTheDocument();
  });

  it("handles session error state with retry callback", async () => {
    const retry = vi.fn();
    renderCenter({ status: "error", retry });

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Tentar novamente" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("shows action errors when mark-read or mark-all-read fails and handles items without conversation link", async () => {
    mockFetchSummary.mockResolvedValue({
      unreadCount: 1,
      byPriority: { high: 0, normal: 1, low: 0 },
    });
    mockFetchItems.mockResolvedValue({
      notifications: [
        {
          id: "n-sys",
          kind: "unknown_kind",
          priority: "low",
          sourceType: "call",
          messageId: "m-sys",
          occurredAt: "invalid-date",
          readAt: null,
        },
      ],
    });
    mockMarkRead.mockRejectedValueOnce(new Error("fail one"));
    mockMarkAllRead.mockRejectedValueOnce(new Error("fail all"));

    setNotificationContext("user-1", "ws-1");
    renderCenter();

    expect(await screen.findByText("Atividade relevante")).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Marcar como lida" }));
    expect(
      await screen.findByText("Não foi possível marcar a notificação como lida."),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Marcar todas como lidas" }));
    expect(
      await screen.findByText("Não foi possível marcar todas as notificações como lidas."),
    ).toBeInTheDocument();
  });
});
