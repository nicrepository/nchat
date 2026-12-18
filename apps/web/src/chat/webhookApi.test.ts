import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createConversationWebhook,
  decideDMWebhookConsent,
  deleteConversationWebhook,
  listConversationWebhooks,
  rotateConversationWebhookSecret,
  testConversationWebhook,
  updateConversationWebhook,
} from "./webhookApi";

const fetchMock = vi.fn();

describe("webhookApi", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockReset();
  });

  function mockJSON(data: unknown, status = 200) {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ data }), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    );
  }

  it("lists channel webhooks and maps summary fields", async () => {
    mockJSON({
      can_manage: true,
      is_dm: false,
      active_count: 1,
      pending_consent_count: 0,
      webhooks: [
        {
          id: "wh-1",
          direction: "incoming",
          name: "CI",
          events: [],
          credential_hint: "nchat_whk_abcd…",
          enabled: true,
          allow_mass_mentions: true,
          consent_status: "not_required",
          health: "active",
          created_by: "u-1",
          created_at: "2026-10-01T00:00:00Z",
          updated_at: "2026-10-01T00:00:00Z",
          can_edit: true,
          can_delete: true,
          can_decide_consent: false,
        },
      ],
    });

    const result = await listConversationWebhooks("channel", "ch-1");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/chat/channels/ch-1/webhooks",
      expect.objectContaining({ method: "GET" }),
    );
    expect(result.canManage).toBe(true);
    expect(result.activeCount).toBe(1);
    expect(result.webhooks[0]).toMatchObject({
      id: "wh-1",
      direction: "incoming",
      name: "CI",
      allowMassMentions: true,
      canEdit: true,
    });
  });

  it("forwards allow_mass_mentions on create and update", async () => {
    const rawWebhook = {
      id: "wh-3",
      direction: "incoming",
      name: "Pager",
      events: [],
      credential_hint: "nchat_whk_9999…",
      enabled: true,
      allow_mass_mentions: true,
      consent_status: "not_required",
      health: "active",
      created_by: "u-1",
      created_at: "2026-10-01T00:00:00Z",
      updated_at: "2026-10-01T00:00:00Z",
      can_edit: true,
      can_delete: true,
      can_decide_consent: false,
    };

    mockJSON({ webhook: rawWebhook, secret: "nchat_whk_once" }, 201);
    const created = await createConversationWebhook("channel", "ch-1", {
      direction: "incoming",
      name: "Pager",
      allowMassMentions: true,
    });
    expect(created.webhook.allowMassMentions).toBe(true);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toMatchObject({
      allow_mass_mentions: true,
    });

    mockJSON({ ...rawWebhook, allow_mass_mentions: false });
    const updated = await updateConversationWebhook("channel", "ch-1", "wh-3", {
      allowMassMentions: false,
    });
    expect(updated.allowMassMentions).toBe(false);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({
      allow_mass_mentions: false,
    });
  });

  it("creates, updates, rotates, tests, consents and deletes via the right routes", async () => {
    const rawWebhook = {
      id: "wh-2",
      direction: "outgoing",
      name: "Deploy",
      target_url: "https://hooks.example.com/1",
      events: ["message.created"],
      credential_hint: "nchat_whk_1234…",
      enabled: true,
      consent_status: "pending",
      health: "active",
      created_by: "u-1",
      created_at: "2026-10-01T00:00:00Z",
      updated_at: "2026-10-01T00:00:00Z",
      can_edit: true,
      can_delete: true,
      can_decide_consent: true,
    };

    mockJSON({ webhook: rawWebhook, secret: "nchat_whk_once" }, 201);
    const created = await createConversationWebhook("group", "dm-1", {
      direction: "outgoing",
      name: "Deploy",
      targetUrl: "https://hooks.example.com/1",
      events: ["message.created"],
    });
    expect(created.secret).toBe("nchat_whk_once");
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/chat/dm/dm-1/webhooks",
      expect.objectContaining({ method: "POST" }),
    );

    mockJSON({ ...rawWebhook, enabled: false });
    const updated = await updateConversationWebhook("direct", "dm-2", "wh-2", { enabled: false });
    expect(updated.enabled).toBe(false);

    mockJSON({ webhook: rawWebhook, secret: "nchat_whk_new" });
    const rotated = await rotateConversationWebhookSecret("channel", "ch-1", "wh-2");
    expect(rotated.secret).toBe("nchat_whk_new");

    mockJSON({ success: true, status_code: 202, latency_ms: 42 });
    const tested = await testConversationWebhook("channel", "ch-1", "wh-2");
    expect(tested).toEqual({ success: true, statusCode: 202, latencyMs: 42, error: undefined });

    mockJSON({ ...rawWebhook, consent_status: "approved" });
    const consented = await decideDMWebhookConsent("dm-2", "wh-2", true);
    expect(consented.consentStatus).toBe("approved");

    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    await deleteConversationWebhook("channel", "ch-1", "wh-2");
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/chat/channels/ch-1/webhooks/wh-2",
      expect.objectContaining({ method: "DELETE" }),
    );
  });
});
