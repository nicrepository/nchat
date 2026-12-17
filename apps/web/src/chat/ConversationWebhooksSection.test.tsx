import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ConversationWebhooksSection from "./ConversationWebhooksSection";
import * as webhookApi from "./webhookApi";

vi.mock("./webhookApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./webhookApi")>();
  return {
    ...actual,
    listConversationWebhooks: vi.fn(),
    createConversationWebhook: vi.fn(),
    updateConversationWebhook: vi.fn(),
    rotateConversationWebhookSecret: vi.fn(),
    testConversationWebhook: vi.fn(),
    decideDMWebhookConsent: vi.fn(),
    deleteConversationWebhook: vi.fn(),
  };
});

describe("ConversationWebhooksSection", () => {
  const baseHook: webhookApi.ConversationWebhook = {
    id: "wh-1",
    direction: "outgoing",
    name: "Deploy",
    targetUrl: "https://hooks.example.com/1",
    events: ["message.created"],
    credentialHint: "nchat_whk_abcd…",
    enabled: true,
    allowMassMentions: false,
    consentStatus: "not_required",
    health: "active",
    consecutiveFailures: 0,
    createdBy: "u-1",
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
    canEdit: true,
    canDelete: true,
    canDecideConsent: false,
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows only the active indicator to non-managers", async () => {
    vi.mocked(webhookApi.listConversationWebhooks).mockResolvedValue({
      canManage: false,
      isDM: false,
      activeCount: 1,
      pendingConsentCount: 0,
      webhooks: [],
    });

    render(<ConversationWebhooksSection kind="channel" conversationId="ch-1" />);
    expect(await screen.findByTestId("chat-webhooks-active-indicator")).toHaveTextContent(
      "1 integração(ões) ativa(s) nesta conversa",
    );
    expect(screen.queryByTestId("chat-webhooks-new")).toBeNull();
  });

  it("creates an incoming webhook and reveals the secret once", async () => {
    vi.mocked(webhookApi.listConversationWebhooks)
      .mockResolvedValueOnce({
        canManage: true,
        isDM: false,
        activeCount: 0,
        pendingConsentCount: 0,
        webhooks: [],
      })
      .mockResolvedValue({
        canManage: true,
        isDM: false,
        activeCount: 1,
        pendingConsentCount: 0,
        webhooks: [{ ...baseHook, direction: "incoming", name: "CI", targetUrl: undefined }],
      });
    vi.mocked(webhookApi.createConversationWebhook).mockResolvedValue({
      webhook: { ...baseHook, direction: "incoming", name: "CI", targetUrl: undefined },
      secret: "nchat_whk_once_secret",
      incomingUrl: "/api/chat/integrations/webhooks/incoming/wh-1",
    });

    render(<ConversationWebhooksSection kind="channel" conversationId="ch-1" />);
    fireEvent.click(await screen.findByTestId("chat-webhooks-new"));
    fireEvent.change(screen.getByLabelText("Nome da integração"), { target: { value: "CI" } });
    fireEvent.click(screen.getByRole("button", { name: "Criar webhook" }));

    expect(await screen.findByTestId("chat-webhook-secret-value")).toHaveTextContent(
      "nchat_whk_once_secret",
    );
    expect(screen.getByTestId("chat-webhook-incoming-url")).toHaveTextContent(
      "/api/chat/integrations/webhooks/incoming/wh-1",
    );
  });

  it("requires confirmation for rotation and deletion, tests manually, and handles DM consent", async () => {
    const dmPending: webhookApi.ConversationWebhook = {
      ...baseHook,
      consentStatus: "pending",
      canEdit: false,
      canDelete: true,
      canDecideConsent: true,
    };
    const channelHook: webhookApi.ConversationWebhook = {
      ...baseHook,
      id: "wh-2",
      health: "failing",
      consecutiveFailures: 3,
      lastDeliveryStatus: 503,
      lastDeliveryError: "http_503",
    };

    vi.mocked(webhookApi.listConversationWebhooks).mockResolvedValue({
      canManage: true,
      isDM: true,
      activeCount: 0,
      pendingConsentCount: 1,
      webhooks: [dmPending, channelHook],
    });
    vi.mocked(webhookApi.decideDMWebhookConsent).mockResolvedValue({
      ...dmPending,
      consentStatus: "approved",
    });
    vi.mocked(webhookApi.testConversationWebhook).mockResolvedValue({
      success: true,
      statusCode: 202,
      latencyMs: 18,
    });
    vi.mocked(webhookApi.rotateConversationWebhookSecret).mockResolvedValue({
      webhook: channelHook,
      secret: "nchat_whk_rotated",
    });
    vi.mocked(webhookApi.deleteConversationWebhook).mockResolvedValue();

    render(<ConversationWebhooksSection kind="direct" conversationId="dm-1" />);
    expect(await screen.findByText("Aguardando consentimento")).toBeInTheDocument();
    expect(screen.getByText("Com falhas")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Aprovar integração" }));
    await waitFor(() =>
      expect(webhookApi.decideDMWebhookConsent).toHaveBeenCalledWith("dm-1", "wh-1", true),
    );

    const testBtn = screen.getByRole("button", { name: "Enviar evento de teste" });
    await waitFor(() => expect(testBtn).toBeEnabled());
    fireEvent.click(testBtn);
    expect(await screen.findByTestId("chat-webhook-test-result")).toHaveTextContent("HTTP 202");

    const rotateBtn = screen.getByRole("button", { name: "Rotacionar segredo" });
    await waitFor(() => expect(rotateBtn).toBeEnabled());
    fireEvent.click(rotateBtn);
    expect(
      screen.getByText("O segredo anterior deixará de funcionar imediatamente após a rotação."),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirmar rotação" }));
    expect(await screen.findByTestId("chat-webhook-secret-value")).toHaveTextContent(
      "nchat_whk_rotated",
    );

    const deleteBtn = screen.getAllByRole("button", { name: "Excluir" })[0];
    await waitFor(() => expect(deleteBtn).toBeEnabled());
    fireEvent.click(deleteBtn);
    fireEvent.click(screen.getByRole("button", { name: "Confirmar exclusão" }));
    await waitFor(() =>
      expect(webhookApi.deleteConversationWebhook).toHaveBeenCalledWith("direct", "dm-1", "wh-1"),
    );
  });

  it("supports opt-in allowMassMentions for incoming channel webhooks and hides it in DMs", async () => {
    const incomingHook: webhookApi.ConversationWebhook = {
      ...baseHook,
      id: "wh-in-1",
      direction: "incoming",
      name: "NIC Support",
      targetUrl: undefined,
      events: [],
      allowMassMentions: false,
    };
    vi.mocked(webhookApi.listConversationWebhooks)
      .mockResolvedValueOnce({
        canManage: true,
        isDM: false,
        activeCount: 1,
        pendingConsentCount: 0,
        webhooks: [incomingHook],
      })
      .mockResolvedValue({
        canManage: true,
        isDM: false,
        activeCount: 1,
        pendingConsentCount: 0,
        webhooks: [{ ...incomingHook, allowMassMentions: true }],
      });
    vi.mocked(webhookApi.createConversationWebhook).mockResolvedValue({
      webhook: { ...incomingHook, id: "wh-in-2", allowMassMentions: true },
      secret: "nchat_whk_secret",
      incomingUrl: "/api/chat/integrations/webhooks/incoming/wh-in-2",
    });
    vi.mocked(webhookApi.updateConversationWebhook).mockResolvedValue({
      ...incomingHook,
      allowMassMentions: true,
    });

    render(<ConversationWebhooksSection kind="channel" conversationId="ch-1" />);

    const toggleMassBtn = await screen.findByTestId("chat-webhook-mass-mentions-wh-in-1");
    expect(toggleMassBtn).toHaveTextContent("Permitir @all");
    fireEvent.click(toggleMassBtn);

    await waitFor(() =>
      expect(webhookApi.updateConversationWebhook).toHaveBeenCalledWith(
        "channel",
        "ch-1",
        "wh-in-1",
        {
          allowMassMentions: true,
        },
      ),
    );
    expect(await screen.findByText("@all permitido")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("chat-webhooks-new"));
    const checkbox = screen.getByTestId("chat-webhook-allow-mass-mentions") as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    fireEvent.change(screen.getByLabelText("Nome da integração"), { target: { value: "Alerts" } });
    fireEvent.click(screen.getByRole("button", { name: "Criar webhook" }));

    await waitFor(() =>
      expect(webhookApi.createConversationWebhook).toHaveBeenCalledWith("channel", "ch-1", {
        direction: "incoming",
        name: "Alerts",
        allowMassMentions: true,
      }),
    );
  });

  it("does not expose allowMassMentions in 1:1 DM webhook creation or cards", async () => {
    vi.mocked(webhookApi.listConversationWebhooks).mockResolvedValue({
      canManage: true,
      isDM: true,
      activeCount: 1,
      pendingConsentCount: 0,
      webhooks: [{ ...baseHook, direction: "incoming", targetUrl: undefined, events: [] }],
    });

    render(<ConversationWebhooksSection kind="direct" conversationId="dm-1" />);
    await screen.findByTestId("chat-webhooks-new");
    expect(screen.queryByTestId("chat-webhook-mass-mentions-wh-1")).toBeNull();
    fireEvent.click(screen.getByTestId("chat-webhooks-new"));
    expect(screen.queryByTestId("chat-webhook-allow-mass-mentions")).toBeNull();
  });
});
