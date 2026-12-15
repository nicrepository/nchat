import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { setTokens } from "../lib/authSession";

const { mockFetchSummary } = vi.hoisted(() => ({
  mockFetchSummary: vi.fn(),
}));

vi.mock("./notificationCenterApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./notificationCenterApi")>();
  return {
    ...actual,
    fetchNotificationSummary: (signal?: AbortSignal) => mockFetchSummary(signal),
  };
});

import { formatNotificationBadge, notificationAccessibleName } from "./notificationBadgeFormat";
import {
  _resetNotificationCenterStore,
  applyAuthoritativeSummary,
} from "./notificationCenterStore";
import SidebarNotificationsItem from "./SidebarNotificationsItem";

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="current-path">{location.pathname}</div>;
}

function renderItem(initialPath = "/chat", compact = false) {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <SidebarNotificationsItem userId="user-1" workspaceId="ws-1" compact={compact} />
      <Routes>
        <Route path="*" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("SidebarNotificationsItem", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetNotificationCenterStore();
    setTokens("token-1");
  });

  it("formats badge thresholds correctly", () => {
    expect(formatNotificationBadge(0, "ready")).toBeNull();
    expect(formatNotificationBadge(1, "ready")).toBe("1");
    expect(formatNotificationBadge(99, "ready")).toBe("99");
    expect(formatNotificationBadge(100, "ready")).toBe("99+");
    expect(formatNotificationBadge(10, "loading")).toBeNull();
    expect(formatNotificationBadge(10, "error")).toBeNull();

    expect(notificationAccessibleName(0, "ready")).toBe("Notificações");
    expect(notificationAccessibleName(1, "ready")).toBe("Notificações, 1 não lida");
    expect(notificationAccessibleName(7, "ready")).toBe("Notificações, 7 não lidas");
    expect(notificationAccessibleName(7, "loading")).toBe("Notificações");
  });

  it("hides badge while loading and when count is zero", async () => {
    let resolveFetch!: (val: unknown) => void;
    mockFetchSummary.mockReturnValue(
      new Promise((resolve) => {
        resolveFetch = resolve;
      }),
    );

    renderItem();
    const link = screen.getByTestId("sidebar-notifications-link");
    expect(link).toHaveAccessibleName("Notificações");
    expect(screen.queryByTestId("sidebar-notifications-badge")).not.toBeInTheDocument();

    resolveFetch({ unreadCount: 0, byPriority: { high: 0, normal: 0, low: 0 } });
    await waitFor(() => expect(link).toHaveAttribute("data-badge-status", "ready"));
    expect(screen.queryByTestId("sidebar-notifications-badge")).not.toBeInTheDocument();
  });

  it("renders exact badge 1..99 and 99+ for 100+ with semantic accessible name", async () => {
    mockFetchSummary.mockResolvedValue({
      unreadCount: 1,
      byPriority: { high: 1, normal: 0, low: 0 },
    });

    renderItem();
    const badge = await screen.findByTestId("sidebar-notifications-badge");
    expect(badge).toHaveTextContent("1");
    expect(screen.getByTestId("sidebar-notifications-link")).toHaveAccessibleName(
      "Notificações, 1 não lida",
    );

    act(() => {
      applyAuthoritativeSummary({ unreadCount: 99, byPriority: { high: 0, normal: 99, low: 0 } });
    });
    expect(screen.getByTestId("sidebar-notifications-badge")).toHaveTextContent("99");

    act(() => {
      applyAuthoritativeSummary({ unreadCount: 100, byPriority: { high: 0, normal: 100, low: 0 } });
    });
    expect(screen.getByTestId("sidebar-notifications-badge")).toHaveTextContent("99+");
    expect(screen.getByTestId("sidebar-notifications-link")).toHaveAccessibleName(
      "Notificações, 100 não lidas",
    );
  });

  it("stays navigable on summary error and hides badge", async () => {
    mockFetchSummary.mockRejectedValue(new Error("network"));
    const user = userEvent.setup();

    renderItem("/chat/channel/c1");
    const link = screen.getByTestId("sidebar-notifications-link");
    await waitFor(() => expect(link).toHaveAttribute("data-badge-status", "error"));
    expect(screen.queryByTestId("sidebar-notifications-badge")).not.toBeInTheDocument();

    await user.click(link);
    expect(screen.getByTestId("current-path")).toHaveTextContent("/notifications");
  });

  it("applies selected state on /notifications and supports keyboard navigation", async () => {
    mockFetchSummary.mockResolvedValue({
      unreadCount: 4,
      byPriority: { high: 1, normal: 3, low: 0 },
    });
    const user = userEvent.setup();

    renderItem("/chat");
    const link = screen.getByTestId("sidebar-notifications-link");
    expect(link).not.toHaveAttribute("aria-current");

    link.focus();
    await user.keyboard("{Enter}");

    expect(screen.getByTestId("current-path")).toHaveTextContent("/notifications");
    expect(link).toHaveAttribute("aria-current", "page");
    // Opening Notifications does not automatically zero the badge.
    expect(await screen.findByTestId("sidebar-notifications-badge")).toHaveTextContent("4");
  });

  it("renders compact mode with tooltip, hidden label, and legible 99+ badge", async () => {
    mockFetchSummary.mockResolvedValue({
      unreadCount: 120,
      byPriority: { high: 10, normal: 110, low: 0 },
    });

    renderItem("/chat", true);
    const link = screen.getByTestId("sidebar-notifications-link");
    expect(link).toHaveAttribute("title", "Notificações");
    expect(link).toHaveAttribute("data-compact", "true");
    expect(screen.queryByText("Notificações")).not.toBeInTheDocument();
    expect(await screen.findByTestId("sidebar-notifications-badge")).toHaveTextContent("99+");
  });
});
