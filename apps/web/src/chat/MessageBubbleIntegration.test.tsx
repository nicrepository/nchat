import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import MessageBubble, { type MessageBubbleProps } from "./MessageBubble";
import { emptyEmojiUsage } from "./emoji/emojiUsage";
import type { Message } from "./chatTypes";

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg-1",
    senderId: "wh-1",
    senderDisplayName: "GitHub",
    senderEmail: "",
    isIntegration: true,
    kind: "user",
    bodyText: "Deploy concluído",
    bodyFormat: "v1",
    isRemoved: false,
    status: "active",
    linkSafetyState: "",
    deletedAt: null,
    createdAt: "2026-10-01T12:00:00Z",
    updatedAt: "2026-10-01T12:00:00Z",
    isEdited: false,
    editCount: 0,
    reactions: [],
    isFavorited: false,
    isForwarded: false,
    ...overrides,
  };
}

function renderBubble(overrides: Partial<MessageBubbleProps>) {
  const props: MessageBubbleProps = {
    message: makeMessage(),
    isMine: false,
    isGrouped: false,
    currentUserId: "user-1",
    workspaceId: "ws-1",
    recentReactionEmojis: [],
    emojiUsage: emptyEmojiUsage,
    onEmojiToneChange: vi.fn(),
    reactionMenuVisible: false,
    pickerOpen: false,
    reactionMenuTouch: false,
    onReactionMenuVisibleChange: vi.fn(),
    onPickerOpenChange: vi.fn(),
    onToggleReaction: vi.fn(),
    onReplyMessage: vi.fn(),
    onReferenceMessage: vi.fn(),
    onToggleFavorite: vi.fn(),
    onEditMessage: vi.fn(),
    onEditForbidden: vi.fn(),
    onDeleteMessage: vi.fn(),
    ...overrides,
  };
  return render(<MessageBubble {...props} />);
}

describe("MessageBubble integration identity", () => {
  it("renders integration badge and non-clickable sender name even when onOpenAuthorDM is provided", () => {
    const onOpenAuthorDM = vi.fn();
    renderBubble({
      message: makeMessage(),
      onOpenAuthorDM,
    });

    const sender = screen.getByTestId("chat-msg-sender");
    expect(sender.tagName).toBe("SPAN");
    expect(sender).toHaveTextContent("GitHub");
    expect(screen.getByTestId("chat-msg-integration-badge")).toHaveTextContent("Integração");
    expect(onOpenAuthorDM).not.toHaveBeenCalled();
  });

  it("does not render integration badge for normal human messages", () => {
    renderBubble({
      message: makeMessage({
        senderId: "user-2",
        senderDisplayName: "Maria",
        isIntegration: false,
      }),
      onOpenAuthorDM: vi.fn(),
    });

    expect(screen.getByTestId("chat-msg-sender").tagName).toBe("BUTTON");
    expect(screen.queryByTestId("chat-msg-integration-badge")).toBeNull();
  });

  it("renders integration Markdown links, italic, horizontal rules, and webhook rich cards", () => {
    const { container } = renderBubble({
      message: makeMessage({
        bodyFormat: "v2",
        bodyText: "Deploy *produção*\n---\nVeja [detalhes](https://ci.example.com/1)",
        webhookAttachments: [
          {
            type: "card",
            title: "Build #99",
            severity: "success",
            fields: [{ label: "Commit", value: "`abc123`" }],
            actions: [{ type: "link", label: "Artifacts", url: "https://ci.example.com/art" }],
          },
        ],
      }),
    });

    expect(screen.getByTestId("chat-msg-integration-badge")).toHaveTextContent("Integração");
    expect(container.querySelector("em")).toHaveTextContent("produção");
    expect(container.querySelector("hr.rtr-hr")).not.toBeNull();
    expect(screen.getByRole("link", { name: "detalhes" })).toHaveAttribute(
      "href",
      "https://ci.example.com/1",
    );
    expect(screen.getByTestId("webhook-card")).toHaveTextContent("Build #99");
    expect(screen.getByRole("link", { name: /Artifacts/ })).toHaveAttribute(
      "href",
      "https://ci.example.com/art",
    );
  });

  it("renders server-validated webhook mentions and degrades unvalidated ones to plain text", () => {
    const anaId = "11111111-1111-4111-8111-111111111111";
    const outsiderId = "22222222-2222-4222-8222-222222222222";
    const { container } = renderBubble({
      message: makeMessage({
        bodyFormat: "v2",
        bodyText: `Ola @[Ana](mention:user:${anaId}) e @[Fora](mention:user:${outsiderId})`,
        webhookMentions: [{ type: "user", id: anaId, label: "Ana Silva" }],
      }),
    });

    const chips = container.querySelectorAll(".rtr-mention");
    expect(chips).toHaveLength(1);
    expect(chips[0]).toHaveTextContent("@Ana Silva");
    expect(container.textContent).toContain("@Fora");
    expect(container.textContent).not.toContain("mention:user:");
  });
});
