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
});
