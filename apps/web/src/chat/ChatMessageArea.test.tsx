/**
 * ChatMessageArea tests.
 *
 * All API calls are mocked at the chatApi module level — no runtime fixtures.
 * The component itself is the unit under test.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { MemoryRouter, Outlet, Route, Routes, useLocation, useNavigate } from "react-router";

import SidebarDetailsPanel, { type SidebarDetailsTarget } from "./SidebarDetailsPanel";
import {
  useDirectMessageCoordinator,
  useDirectMessageError,
  type DirectMessageCoordinator,
} from "./directMessage";

import { ApiRequestError } from "../lib/api";

import type {
  ActiveDirectCallSession,
  ActiveResourceCallSession,
  ChatOutletContext,
} from "./ChatShell";
import type { Call } from "./callState";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { clearTokens, setTokens } from "../lib/authSession";
import { flushResizeObservers, observedElements } from "../setupTests";
import ChatMessageArea from "./ChatMessageArea";
import { LONG_PRESS_MS } from "./useMessageTouchGestures";
import { withMessageJump } from "./useConversationTarget";
import { isCatalogedEmoji, loadEmojiCatalog, resetEmojiCatalogCache } from "./emoji/emojiCatalog";
import { avatarColorFor } from "./messageDisplay";
import {
  parseQuoteAuthorDisplayName,
  type Message,
  type MessagePage,
  type MessageSecuritySnapshot,
} from "./chatTypes";
import type { MessageLink } from "./messageLinks";
import type { ReadProgress } from "./readCursor";
import type { ReadTarget } from "./readCursorWriter";
import { acceptServerRead, applyReadProgress, type ReadRow } from "./sidebarReadState";
import type {
  WSClientErrorEvent,
  WSMessageCreatedEvent,
  WSMessageLinkSafetyChangedEvent,
  WSMessageLinkUpdatedEvent,
  WSMessagePayload,
  WSMessageUpdatedEvent,
  WSReactionUpdatedEvent,
  WSSubscribedEvent,
  WSTypingUpdatedEvent,
} from "./useChatWebSocket";
import { useChatWebSocket } from "./useChatWebSocket";
import * as chatApi from "./chatApi";

// ── TipTap public-event helper ────────────────────────────────────────────────

async function fillEditor(element: HTMLElement, text: string) {
  await waitFor(() => expect(element).toHaveAttribute("contenteditable", "true"));
  fireEvent.paste(element, {
    clipboardData: {
      getData: (type: string) => (type === "text/plain" ? text : ""),
      types: ["text/plain"],
      files: [],
    },
  });
  await waitFor(() => expect(element).toHaveTextContent(text));
}

async function replaceEditorText(element: HTMLElement, text: string) {
  element.focus();
  await userEvent.keyboard("{Control>}a{/Control}{Backspace}");
  await fillEditor(element, text);
}

// ── Mock chatApi ──────────────────────────────────────────────────────────────

const {
  mockFetchChannelMessages,
  mockFetchChannelMessage,
  mockFetchChannelMessageSecuritySnapshots,
  mockPostChannelMessage,
  mockForwardChannelMessage,
  mockFetchDMMessages,
  mockFetchDMMessage,
  mockFetchDMMessageSecuritySnapshots,
  mockPostDMMessage,
  mockFetchAllowedReactionEmojis,
  mockFavoriteMessage,
  mockUnfavoriteMessage,
  mockFetchPins,
  mockPinMessage,
  mockUnpinMessage,
  mockEditMessage,
  mockDeleteMessage,
  mockGetMessageHistory,
  mockFetchChannelDetails,
  mockFetchChannelMembers,
  mockFetchGroupDetails,
  mockFetchDirectProfile,
  mockFetchChannelAttachments,
  mockGetOrCreateDirectDM,
  wsMockState,
} = vi.hoisted(() => ({
  mockFetchChannelMessages:
    vi.fn<
      (channelId: string, beforeCursor?: string, signal?: AbortSignal) => Promise<MessagePage>
    >(),
  mockFetchChannelMessage:
    vi.fn<(channelId: string, messageId: string, signal?: AbortSignal) => Promise<Message>>(),
  mockFetchChannelMessageSecuritySnapshots: vi.fn(),
  mockPostChannelMessage:
    vi.fn<
      (
        channelId: string,
        bodyText: string,
        parentMessageId?: string,
        referencedMessageId?: string,
        signal?: AbortSignal,
      ) => Promise<Message>
    >(),
  mockForwardChannelMessage:
    vi.fn<
      (
        destinationChannelId: string,
        sourceMessageId: string,
        idempotencyKey: string,
        signal?: AbortSignal,
      ) => Promise<Message>
    >(),
  mockFetchDMMessages:
    vi.fn<
      (conversationId: string, beforeCursor?: string, signal?: AbortSignal) => Promise<MessagePage>
    >(),
  mockFetchDMMessage:
    vi.fn<(conversationId: string, messageId: string, signal?: AbortSignal) => Promise<Message>>(),
  mockFetchDMMessageSecuritySnapshots: vi.fn(),
  mockPostDMMessage:
    vi.fn<
      (
        conversationId: string,
        bodyText: string,
        parentMessageId?: string,
        referencedMessageId?: string,
        signal?: AbortSignal,
      ) => Promise<Message>
    >(),
  mockFetchAllowedReactionEmojis: vi.fn<() => Promise<string[]>>(),
  mockFavoriteMessage: vi.fn<(id: string) => Promise<void>>(),
  mockUnfavoriteMessage: vi.fn<(id: string) => Promise<void>>(),
  mockFetchPins:
    vi.fn<
      (target: { kind: "channel" | "dm"; id: string }, signal?: AbortSignal) => Promise<unknown[]>
    >(),
  mockPinMessage:
    vi.fn<(target: { kind: "channel" | "dm"; id: string }, messageId: string) => Promise<void>>(),
  mockUnpinMessage:
    vi.fn<(target: { kind: "channel" | "dm"; id: string }, messageId: string) => Promise<void>>(),
  mockEditMessage:
    vi.fn<(messageId: string, body: string, bodyFormat: number) => Promise<Message>>(),
  mockDeleteMessage: vi.fn<(messageId: string) => Promise<Message>>(),
  mockGetMessageHistory: vi.fn(),
  mockFetchChannelDetails: vi.fn(),
  mockFetchChannelMembers: vi.fn(),
  mockFetchGroupDetails: vi.fn(),
  mockFetchDirectProfile: vi.fn(),
  mockFetchChannelAttachments: vi.fn(),
  mockGetOrCreateDirectDM:
    vi.fn<
      (
        otherUserId: string,
        signal?: AbortSignal,
      ) => Promise<{ conversationId: string; created: boolean }>
    >(),
  wsMockState: {
    capturedWSMessageCreated: null as ((event: WSMessageCreatedEvent) => void) | null,
    capturedWSMessageUpdated: null as ((event: WSMessageUpdatedEvent) => void) | null,
    capturedWSLinkUpdated: null as ((event: WSMessageLinkUpdatedEvent) => void) | null,
    capturedWSLinkSafetyChanged: null as ((event: WSMessageLinkSafetyChangedEvent) => void) | null,
    capturedReactionUpdated: null as ((event: WSReactionUpdatedEvent) => void) | null,
    capturedReactionError: null as ((event: WSClientErrorEvent) => void) | null,
    capturedSubscribed: null as ((event: WSSubscribedEvent) => void) | null,
    capturedOnTypingUpdated: null as ((event: WSTypingUpdatedEvent) => void) | null,
    toggleReaction: vi.fn(() => true),
    sendTyping: vi.fn(() => true),
  },
}));

vi.mock("./chatApi", () => ({
  // The realtime payload mapper's avatar normaliser; no payload here has one.
  safeAvatarUrl: () => undefined,
  MessageEditError: class MessageEditError extends Error {
    readonly status: number;
    readonly reason: string;

    constructor(status: number, reason: string, message: string) {
      super(message);
      this.name = "MessageEditError";
      this.status = status;
      this.reason = reason;
    }
  },
  fetchSidebarData: vi.fn(),
  fetchChannels: vi.fn(),
  fetchDMs: vi.fn(),
  fetchChannelMessages: (channelId: string, beforeCursor?: string, signal?: AbortSignal) =>
    mockFetchChannelMessages(channelId, beforeCursor, signal),
  fetchChannelMessage: mockFetchChannelMessage,
  fetchChannelMessageSecuritySnapshots: mockFetchChannelMessageSecuritySnapshots,
  postChannelMessage: (
    channelId: string,
    bodyText: string,
    parentMessageId?: string,
    referencedMessageId?: string,
    signal?: AbortSignal,
  ) => mockPostChannelMessage(channelId, bodyText, parentMessageId, referencedMessageId, signal),
  forwardChannelMessage: (
    destinationChannelId: string,
    sourceMessageId: string,
    idempotencyKey: string,
    signal?: AbortSignal,
  ) => mockForwardChannelMessage(destinationChannelId, sourceMessageId, idempotencyKey, signal),
  fetchDMMessages: (conversationId: string, beforeCursor?: string, signal?: AbortSignal) =>
    mockFetchDMMessages(conversationId, beforeCursor, signal),
  postDMMessage: (
    conversationId: string,
    bodyText: string,
    parentMessageId?: string,
    referencedMessageId?: string,
    signal?: AbortSignal,
  ) => mockPostDMMessage(conversationId, bodyText, parentMessageId, referencedMessageId, signal),
  fetchDMMessage: mockFetchDMMessage,
  fetchDMMessageSecuritySnapshots: mockFetchDMMessageSecuritySnapshots,
  fetchAllowedReactionEmojis: mockFetchAllowedReactionEmojis,
  favoriteMessage: (id: string) => mockFavoriteMessage(id),
  unfavoriteMessage: (id: string) => mockUnfavoriteMessage(id),
  fetchPins: (target: { kind: "channel" | "dm"; id: string }, signal?: AbortSignal) =>
    mockFetchPins(target, signal),
  pinMessage: (target: { kind: "channel" | "dm"; id: string }, messageId: string) =>
    mockPinMessage(target, messageId),
  unpinMessage: (target: { kind: "channel" | "dm"; id: string }, messageId: string) =>
    mockUnpinMessage(target, messageId),
  editMessage: (messageId: string, body: string, bodyFormat: number) =>
    mockEditMessage(messageId, body, bodyFormat),
  deleteMessage: (messageId: string) => mockDeleteMessage(messageId),
  getMessageHistory: (...args: unknown[]) => mockGetMessageHistory(...args),
  fetchChannelDetails: (channelId: string, signal?: AbortSignal) =>
    mockFetchChannelDetails(channelId, signal),
  fetchChannelMembers: (channelId: string, signal?: AbortSignal, cursor?: string) =>
    mockFetchChannelMembers(channelId, signal, cursor),
  fetchGroupDetails: (conversationId: string, signal?: AbortSignal) =>
    mockFetchGroupDetails(conversationId, signal),
  fetchDirectProfile: (conversationId: string, signal?: AbortSignal) =>
    mockFetchDirectProfile(conversationId, signal),
  getOrCreateDirectDM: (otherUserId: string, signal?: AbortSignal) =>
    mockGetOrCreateDirectDM(otherUserId, signal),
}));

// file-service lives behind its own client; the panel's files section is mocked
// here exactly like the chat endpoints above.
vi.mock("./filesApi", () => ({
  fetchConversationAttachments: (
    target: { kind: "channel" | "dm"; id: string },
    limit: number,
    signal?: AbortSignal,
  ) => mockFetchChannelAttachments(target, limit, signal),
  // The panel reads pages (issue #897); every fixture here is a single page.
  fetchConversationAttachmentPage: (
    target: { kind: "channel" | "dm"; id: string },
    page: { limit: number },
    signal?: AbortSignal,
  ) =>
    Promise.resolve(mockFetchChannelAttachments(target, page.limit, signal)).then(
      (attachments) => ({ attachments, nextCursor: null }),
    ),
  // The panel's file rows render a thumbnail and a video player. Neither is
  // exercised here — no fixture is previewable or a video — but both modules
  // read the export at render time, so it has to exist.
  fetchAttachmentPreview: () => Promise.reject(new Error("not used")),
  fetchAttachmentContent: () => Promise.reject(new Error("not used")),
}));

// useChatWebSocket is a no-op in component tests — WS behaviour is tested in
// useChatWebSocket.test.ts.
vi.mock("./useChatWebSocket", () => ({
  useChatWebSocket: vi.fn(
    ({
      onMessageCreated,
      onMessageUpdated,
      onMessageLinkUpdated,
      onMessageLinkSafetyChanged,
      onReactionUpdated,
      onReactionError,
      onSubscribed,
      onTypingUpdated,
    }: {
      onMessageCreated: (event: WSMessageCreatedEvent) => void;
      onMessageUpdated?: (event: WSMessageUpdatedEvent) => void;
      onMessageLinkUpdated?: (event: WSMessageLinkUpdatedEvent) => void;
      onMessageLinkSafetyChanged?: (event: WSMessageLinkSafetyChangedEvent) => void;
      onReactionUpdated?: (event: WSReactionUpdatedEvent) => void;
      onReactionError?: (event: WSClientErrorEvent) => void;
      onSubscribed?: (event: WSSubscribedEvent) => void;
      onTypingUpdated?: (event: WSTypingUpdatedEvent) => void;
    }) => {
      wsMockState.capturedWSMessageCreated = onMessageCreated;
      wsMockState.capturedWSMessageUpdated = onMessageUpdated ?? null;
      wsMockState.capturedWSLinkUpdated = onMessageLinkUpdated ?? null;
      wsMockState.capturedWSLinkSafetyChanged = onMessageLinkSafetyChanged ?? null;
      wsMockState.capturedReactionUpdated = onReactionUpdated ?? null;
      wsMockState.capturedReactionError = onReactionError ?? null;
      wsMockState.capturedSubscribed = onSubscribed ?? null;
      wsMockState.capturedOnTypingUpdated = onTypingUpdated ?? null;
      return {
        toggleReaction: wsMockState.toggleReaction,
        sendTyping: wsMockState.sendTyping,
        connectionStatus: "connected",
      };
    },
  ),
}));

// ── Fixtures (test-only) ──────────────────────────────────────────────────────

const makeMessage = (overrides: Partial<Message> = {}): Message => ({
  id: "msg-1",
  senderId: "user-abc",
  senderDisplayName: "",
  senderEmail: "",
  kind: "user",
  bodyText: "Olá, mundo!",
  bodyFormat: "v1",
  isRemoved: false,
  status: "active",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  isEdited: false,
  editCount: 0,
  reactions: [],
  isFavorited: false,
  isForwarded: false,
  ...overrides,
});

const emptyPage: MessagePage = { messages: [], nextCursor: "" };

const messagePage = (messages: Message[]): MessagePage => ({ messages, nextCursor: "" });

// Channel-details payload keyed by channel, so a test that switches channels can
// assert the panel followed the switch rather than kept the first channel's data.
/**
 * jsdom performs no layout, so a test has to define the scroll container's
 * geometry by hand — and doing that in the same step as the scroll event makes
 * a simulated reader indistinguishable from an async reflow.
 *
 * #788: ChatMessageArea reads a reader's intent only from a scroll event whose
 * scrollHeight is unchanged since the previous one, because an event that also
 * grew the timeline describes a layout that shifted underneath a stationary
 * viewport, not a person. So a simulated scroll settles the geometry first,
 * the way a browser settles it at layout time before anyone can scroll.
 */
function settleListLayout(list: HTMLElement, scrollHeight: number, clientHeight: number) {
  Object.defineProperty(list, "scrollHeight", { configurable: true, value: scrollHeight });
  Object.defineProperty(list, "clientHeight", { configurable: true, value: clientHeight });
  fireEvent.scroll(list);
}

/**
 * A scrollport whose scrollbar is part of the page (#880).
 *
 * The border box is wider than the content box by the bar's width, which is
 * what lets a drag on it reach the page as a pointer — and therefore what
 * makes an animated trip interruptible. jsdom lays out neither, so a test that
 * wants an animation has to say so.
 */
function withClassicScrollbar(list: HTMLElement, clientWidth = 400, scrollbarWidth = 15) {
  Object.defineProperty(list, "clientWidth", { configurable: true, value: clientWidth });
  Object.defineProperty(list, "offsetWidth", {
    configurable: true,
    value: clientWidth + scrollbarWidth,
  });
}

/** The reader's own scroll: only scrollTop moves, exactly as in a browser. */
function userScrollTo(list: HTMLElement, scrollTop: number) {
  Object.defineProperty(list, "scrollTop", {
    configurable: true,
    writable: true,
    value: scrollTop,
  });
  fireEvent.scroll(list);
}

function groupDetailsFor(conversationId: string) {
  return {
    id: conversationId,
    name: `Grupo ${conversationId}`,
    createdAt: "2024-03-04T15:00:00.000Z",
    participantCount: 4,
    participants: [
      { userId: "me-123", displayName: `Participante de ${conversationId}` },
      // Deliberately offline: a group lists everyone, connected or not.
      {
        userId: "other-1",
        displayName: `Offline de ${conversationId}`,
        presence: "offline" as const,
      },
    ],
  };
}

// The 1:1 profile payload, keyed by conversation, so a test that switches DMs
// can assert the panel followed the switch rather than kept the first person.
function directProfileFor(conversationId: string) {
  return {
    // The tag comes from the client, which validated the one the server sent.
    kind: "direct" as const,
    conversationId,
    profile: {
      userId: `outro-de-${conversationId}`,
      displayName: `Perfil de ${conversationId}`,
      email: `${conversationId}@nic.test`,
      presence: "online" as const,
    },
  };
}

function channelDetailsFor(channelId: string) {
  return {
    id: channelId,
    slug: channelId,
    name: `Canal ${channelId}`,
    type: "public" as const,
    createdAt: "2024-01-12T09:30:00.000Z",
    memberCount: 3,
    onlineCount: 1,
    onlineMembers: [
      {
        userId: "me-123",
        displayName: `Membro de ${channelId}`,
        role: "member" as const,
        presence: "online" as const,
      },
    ],
  };
}

// ── Render helpers ────────────────────────────────────────────────────────────

function renderChannelArea(channelId = "geral") {
  return render(
    <MemoryRouter initialEntries={[`/chat/channel/${encodeURIComponent(channelId)}`]}>
      <Routes>
        <Route path="/chat/channel/:id" element={<ChatMessageArea kind="channel" />} />
      </Routes>
    </MemoryRouter>,
  );
}

function renderDMArea(dmId = "dm-juliane") {
  return render(
    <MemoryRouter initialEntries={[`/chat/dm/${encodeURIComponent(dmId)}`]}>
      <Routes>
        <Route path="/chat/dm/:id" element={<ChatMessageArea kind="dm" />} />
      </Routes>
    </MemoryRouter>,
  );
}

function renderChannelAreaForUser(currentUserId = "me-123") {
  return render(
    <MemoryRouter initialEntries={["/chat/channel/geral"]}>
      <Routes>
        <Route
          path="/chat"
          element={
            <ParentWithContext
              ctx={{ currentUserId, workspaceId: "workspace-1", channels: [], dms: [] }}
            />
          }
        >
          <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

const rf09SourceMessageID = "22222222-2222-4222-8222-222222222222";
const rf09SecondMessageID = "44444444-4444-4444-8444-444444444444";
const rf09SourceChannelID = "11111111-1111-4111-8111-111111111111";
const rf09SourceDMID = "33333333-3333-4333-8333-333333333333";

function renderPendingReference(
  messageId = rf09SourceMessageID,
  source: { kind: "channel" | "dm"; id: string } = {
    kind: "channel",
    id: rf09SourceChannelID,
  },
) {
  return renderPendingReferenceState({
    referencedMessageId: messageId,
    referenceTargetKind: source.kind,
    referenceTargetId: source.id,
  });
}

function renderPendingReferenceState(state: unknown) {
  return render(
    <MemoryRouter
      initialEntries={[
        {
          pathname: "/chat/channel/destination",
          state,
        },
      ]}
    >
      <Routes>
        <Route
          path="/chat"
          element={
            <ParentWithContext
              ctx={{
                currentUserId: "me-123",
                workspaceId: "workspace-1",
                channels: [
                  { id: "destination", name: "Destino", type: "public", canWrite: true },
                  {
                    id: rf09SourceChannelID,
                    name: "Origem privada",
                    type: "private",
                    canWrite: true,
                  },
                ],
                dms: [
                  {
                    id: rf09SourceDMID,
                    type: "1:1",
                    name: "Conversa privada",
                    participants: [],
                  },
                ],
              }}
            />
          }
        >
          <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

/**
 * A DOMRect for the geometry tests: jsdom reports every box as zero-sized, so a
 * placement test has to say what the browser would have measured.
 */
function domRect(rect: Partial<DOMRect>): DOMRect {
  return {
    x: 0,
    y: 0,
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
    width: 0,
    height: 0,
    ...rect,
    toJSON: () => ({}),
  } as DOMRect;
}

/**
 * The layout jsdom never gives the timeline. The hover toolbar is placed inside
 * the band the list occupies, against a bubble the reader can see (issue
 * #839); with no boxes there is no band, no visible bubble, and no toolbar
 * would ever open. So the list fills the window here, every bubble sits inside
 * it, and either picker's button sits inside the window — and a test that mocks
 * rects of its own falls back to this rather than to a zero box.
 */
function layoutRect(this: Element): DOMRect {
  if (this.classList.contains("chat-msg-area__list")) {
    return domRect({ right: 1024, bottom: 768, width: 1024, height: 768 });
  }
  if (this.classList.contains("chat-msg-area__msg-bubble")) {
    return domRect({ top: 300, bottom: 340, left: 100, right: 400, width: 300, height: 40 });
  }
  const label = this.getAttribute("aria-label");
  if (label === "Mais reações" || label === "Inserir emoji") {
    return domRect({ top: 260, bottom: 290, left: 300, right: 330, width: 30, height: 30 });
  }
  return domRect({});
}

async function openFullReactionPicker(messageIndex = 0) {
  const bubbles = await screen.findAllByTestId("chat-msg-bubble");
  fireEvent.mouseEnter(bubbles[messageIndex]);
  await userEvent.click(screen.getByRole("button", { name: "Mais reações" }));
}

// ── Setup / teardown ──────────────────────────────────────────────────────────

let layoutSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  setTokens("test-at");
  localStorage.clear();
  layoutSpy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(layoutRect);
  wsMockState.capturedWSMessageCreated = null;
  wsMockState.capturedWSMessageUpdated = null;
  wsMockState.capturedWSLinkUpdated = null;
  wsMockState.capturedWSLinkSafetyChanged = null;
  wsMockState.capturedReactionUpdated = null;
  wsMockState.capturedReactionError = null;
  wsMockState.capturedSubscribed = null;
  wsMockState.capturedOnTypingUpdated = null;
  vi.clearAllMocks();
  vi.mocked(useChatWebSocket).mockImplementation(
    ({
      onMessageCreated,
      onMessageUpdated,
      onMessageLinkUpdated,
      onMessageLinkSafetyChanged,
      onReactionUpdated,
      onReactionError,
      onSubscribed,
      onTypingUpdated,
    }) => {
      wsMockState.capturedWSMessageCreated = onMessageCreated;
      wsMockState.capturedWSMessageUpdated = onMessageUpdated ?? null;
      wsMockState.capturedWSLinkUpdated = onMessageLinkUpdated ?? null;
      wsMockState.capturedWSLinkSafetyChanged = onMessageLinkSafetyChanged ?? null;
      wsMockState.capturedReactionUpdated = onReactionUpdated ?? null;
      wsMockState.capturedReactionError = onReactionError ?? null;
      wsMockState.capturedSubscribed = onSubscribed ?? null;
      wsMockState.capturedOnTypingUpdated = onTypingUpdated ?? null;
      return {
        toggleReaction: wsMockState.toggleReaction,
        sendTyping: wsMockState.sendTyping,
        connectionStatus: "connected",
      };
    },
  );
  mockFetchAllowedReactionEmojis.mockResolvedValue([
    "👍",
    "❤️",
    "😂",
    "🎉",
    "😮",
    "😢",
    "👎",
    "🔥",
    "🙌",
    "👏",
    "✅",
    "👀",
    "🚀",
    "💯",
    "😍",
    "🤔",
  ]);
  mockFetchPins.mockResolvedValue([]);
  mockFetchChannelMessageSecuritySnapshots.mockResolvedValue([]);
  mockFetchDMMessageSecuritySnapshots.mockResolvedValue([]);
  mockPinMessage.mockResolvedValue(undefined);
  mockUnpinMessage.mockResolvedValue(undefined);
  mockGetMessageHistory.mockResolvedValue({ entries: [], nextCursor: undefined });
  mockFetchChannelDetails.mockImplementation((channelId: string) =>
    Promise.resolve(channelDetailsFor(channelId)),
  );
  mockFetchChannelMembers.mockImplementation((channelId: string) =>
    Promise.resolve({
      memberCount: 1,
      members: [
        {
          userId: "me-123",
          displayName: `Membro de ${channelId}`,
          role: "member" as const,
        },
      ],
    }),
  );
  mockFetchGroupDetails.mockRejectedValue(new Error("group details not stubbed for this test"));
  mockFetchChannelAttachments.mockResolvedValue([]);
  mockFetchGroupDetails.mockImplementation((conversationId: string) =>
    Promise.resolve(groupDetailsFor(conversationId)),
  );
  mockFetchDirectProfile.mockImplementation((conversationId: string) =>
    Promise.resolve(directProfileFor(conversationId)),
  );
  mockGetOrCreateDirectDM.mockResolvedValue({ conversationId: "dm-created", created: true });
  mockForwardChannelMessage.mockResolvedValue(makeMessage({ id: "forwarded", isForwarded: true }));
  // jsdom does not implement scrollIntoView; mock it so the branch is reachable.
  window.Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  vi.useRealTimers();
  layoutSpy.mockRestore();
  clearTokens();
});

function renderForwardingArea(messages: Message[]) {
  mockFetchChannelMessages.mockResolvedValue(messagePage(messages));
  return render(
    <MemoryRouter initialEntries={["/chat/channel/current"]}>
      <Routes>
        <Route
          path="/chat"
          element={
            <ParentWithContext
              ctx={{
                currentUserId: "me-123",
                workspaceId: "workspace-1",
                channels: [
                  { id: "current", name: "Atual", type: "public", canWrite: true },
                  {
                    id: "destination-a",
                    name: "Destino Alfa",
                    type: "public",
                    canWrite: true,
                  },
                  {
                    id: "destination-b",
                    name: "Equipe Beta",
                    type: "private",
                    canWrite: true,
                  },
                ],
                dms: [],
              }}
            />
          }
        >
          <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe("ChatMessageArea — RF-08 forwarding", () => {
  it("opens the searchable dialog, submits once, and closes only after success", async () => {
    let resolveForward!: (message: Message) => void;
    mockForwardChannelMessage.mockReturnValue(
      new Promise((resolve) => {
        resolveForward = resolve;
      }),
    );
    renderForwardingArea([makeMessage({ id: "source-1", senderId: "other" })]);
    const bubble = await screen.findByTestId("chat-msg-bubble");
    fireEvent.mouseEnter(bubble);
    await userEvent.click(screen.getByRole("button", { name: "Encaminhar" }));

    const dialog = screen.getByRole("dialog", { name: "Encaminhar mensagem" });
    const dialogQueries = within(dialog);
    expect(dialog).toBeVisible();
    const search = dialogQueries.getByRole("searchbox", { name: "Buscar canal" });
    expect(search).toHaveFocus();
    expect(dialogQueries.queryByRole("button", { name: "Atual" })).not.toBeInTheDocument();
    const confirm = dialogQueries.getByRole("button", { name: "Encaminhar" });
    expect(confirm).toBeDisabled();

    await userEvent.type(search, "beta");
    expect(dialogQueries.queryByRole("button", { name: "Destino Alfa" })).not.toBeInTheDocument();
    await userEvent.click(dialogQueries.getByRole("button", { name: "Equipe Beta" }));
    expect(dialogQueries.getByRole("button", { name: "Equipe Beta" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await userEvent.dblClick(confirm);

    expect(mockForwardChannelMessage).toHaveBeenCalledTimes(1);
    expect(mockForwardChannelMessage).toHaveBeenCalledWith(
      "destination-b",
      "source-1",
      expect.any(String),
      expect.any(AbortSignal),
    );
    expect(dialogQueries.getByRole("button", { name: "Encaminhando…" })).toBeDisabled();
    expect(dialog).toBeVisible();

    resolveForward(makeMessage({ id: "forwarded", isForwarded: true }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Encaminhar mensagem" })).not.toBeInTheDocument(),
    );
  });

  it("cancels without calling the API and reports an empty search", async () => {
    renderForwardingArea([makeMessage({ id: "source-1" })]);
    fireEvent.mouseEnter(await screen.findByTestId("chat-msg-bubble"));
    await userEvent.click(screen.getByRole("button", { name: "Encaminhar" }));
    const dialog = screen.getByRole("dialog", { name: "Encaminhar mensagem" });
    const dialogQueries = within(dialog);
    await userEvent.type(
      dialogQueries.getByRole("searchbox", { name: "Buscar canal" }),
      "inexistente",
    );
    expect(dialogQueries.getByText("Nenhum canal encontrado para a busca.")).toBeVisible();
    await userEvent.click(dialogQueries.getByRole("button", { name: "Cancelar" }));
    expect(screen.queryByRole("dialog", { name: "Encaminhar mensagem" })).not.toBeInTheDocument();
    expect(mockForwardChannelMessage).not.toHaveBeenCalled();
  });

  it("keeps context after failure and allows retry", async () => {
    mockForwardChannelMessage
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce(makeMessage({ id: "forwarded", isForwarded: true }));
    renderForwardingArea([makeMessage({ id: "source-1" })]);
    fireEvent.mouseEnter(await screen.findByTestId("chat-msg-bubble"));
    await userEvent.click(screen.getByRole("button", { name: "Encaminhar" }));
    const dialogQueries = within(screen.getByRole("dialog", { name: "Encaminhar mensagem" }));
    await userEvent.click(dialogQueries.getByRole("button", { name: "Destino Alfa" }));
    await userEvent.click(dialogQueries.getByRole("button", { name: "Encaminhar" }));

    expect(await dialogQueries.findByRole("alert")).toHaveTextContent(
      "Não foi possível encaminhar",
    );
    expect(dialogQueries.getByRole("button", { name: "Destino Alfa" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await userEvent.click(dialogQueries.getByRole("button", { name: "Encaminhar" }));
    await waitFor(() => expect(mockForwardChannelMessage).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("uses the newly selected source and does not offer forwarding for removed messages", async () => {
    renderForwardingArea([
      makeMessage({ id: "source-1" }),
      makeMessage({ id: "source-2", bodyText: "segunda" }),
      makeMessage({ id: "removed", isRemoved: true, status: "deleted", bodyText: "" }),
    ]);
    const bubbles = await screen.findAllByTestId("chat-msg-bubble");
    fireEvent.mouseEnter(bubbles[0]);
    await userEvent.click(screen.getByRole("button", { name: "Encaminhar" }));
    await userEvent.click(
      within(screen.getByRole("dialog", { name: "Encaminhar mensagem" })).getByRole("button", {
        name: "Cancelar",
      }),
    );
    fireEvent.mouseEnter(bubbles[1]);
    await userEvent.click(screen.getByRole("button", { name: "Encaminhar" }));
    const dialogQueries = within(screen.getByRole("dialog", { name: "Encaminhar mensagem" }));
    await userEvent.click(dialogQueries.getByRole("button", { name: "Destino Alfa" }));
    await userEvent.click(dialogQueries.getByRole("button", { name: "Encaminhar" }));
    await waitFor(() =>
      expect(mockForwardChannelMessage).toHaveBeenCalledWith(
        "destination-a",
        "source-2",
        expect.any(String),
        expect.any(AbortSignal),
      ),
    );
    fireEvent.mouseEnter(bubbles[2]);
    expect(screen.queryByRole("button", { name: "Encaminhar" })).not.toBeInTheDocument();
  });

  it("keeps the captured source channel excluded while navigation changes the active route", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "source-1", senderId: "other" })]),
    );
    const ctx: ChatOutletContext = {
      currentUserId: "me-123",
      workspaceId: "workspace-1",
      channels: [
        { id: "current", name: "Atual", type: "public", canWrite: true },
        { id: "next", name: "Próximo", type: "public", canWrite: true },
        { id: "destination", name: "Destino", type: "public", canWrite: true },
      ],
      dms: [],
    };
    function NavigationParent() {
      const navigate = useNavigate();
      return (
        <>
          <button type="button" onClick={() => navigate("/chat/channel/next")}>
            Navegar
          </button>
          <Outlet context={ctx} />
        </>
      );
    }
    render(
      <MemoryRouter initialEntries={["/chat/channel/current"]}>
        <Routes>
          <Route path="/chat" element={<NavigationParent />}>
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.mouseEnter(await screen.findByTestId("chat-msg-bubble"));
    await userEvent.click(screen.getByRole("button", { name: "Encaminhar" }));
    expect(
      within(screen.getByRole("dialog", { name: "Encaminhar mensagem" })).queryByRole("button", {
        name: "Atual",
      }),
    ).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Navegar" }));

    const dialog = within(screen.getByRole("dialog", { name: "Encaminhar mensagem" }));
    expect(dialog.queryByRole("button", { name: "Atual" })).not.toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "Próximo" })).toBeVisible();
  });

  it("renders the server forwarding marker without changing the safe body renderer", async () => {
    renderForwardingArea([
      makeMessage({ id: "normal", bodyText: "normal" }),
      makeMessage({ id: "forwarded", bodyText: "<img src=x onerror=alert(1)>", isForwarded: true }),
    ]);
    expect(await screen.findByTestId("chat-message-forwarded")).toHaveTextContent(
      "Mensagem encaminhada",
    );
    expect(screen.getAllByTestId("chat-message-forwarded")).toHaveLength(1);
    expect(screen.getByText("<img src=x onerror=alert(1)>")).toBeVisible();
    expect(document.querySelector("img[src='x']")).toBeNull();
  });
});

// ── Header rendering ──────────────────────────────────────────────────────────

describe("ChatMessageArea — channel header", () => {
  it("renders channel header with channel name", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "me-123",
                  workspaceId: "workspace-1",
                  channels: [{ id: "geral", name: "geral", type: "public", canWrite: true }],
                  dms: [],
                }}
              />
            }
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    const header = await screen.findByTestId("chat-msg-header");
    expect(header).toBeInTheDocument();
    expect(header).toHaveTextContent("geral");
  });

  // Issue #1024: the header draws the same ChannelIcon as the sidebar, from the
  // visibility the sidebar payload already carries, and says "privado" in words.
  it.each([
    ["public", "Canal geral"],
    ["private", "Canal privado geral"],
  ] as const)("draws a %s channel's identity and names it", async (type, heading) => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "me-123",
                  workspaceId: "workspace-1",
                  channels: [{ id: "geral", name: "geral", type, canWrite: true }],
                  dms: [],
                }}
              />
            }
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    const header = await screen.findByTestId("chat-msg-header");
    expect(within(header).getByRole("heading", { level: 1, name: heading })).toHaveTextContent(
      /^geral$/,
    );
    expect(header.querySelector("svg[data-channel-icon]")).toHaveAttribute(
      "data-channel-icon",
      type,
    );
    expect(header.querySelector("img")).toBeNull();
  });

  it("renders DM header with DM name", async () => {
    mockFetchDMMessages.mockResolvedValue(emptyPage);
    render(
      <MemoryRouter initialEntries={["/chat/dm/dm-juliane"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "me-123",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [{ id: "dm-juliane", type: "1:1", name: "dm-juliane", participants: [] }],
                }}
              />
            }
          >
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    const header = await screen.findByTestId("chat-msg-header");
    expect(header).toBeInTheDocument();
    expect(header).toHaveTextContent("dm-juliane");
  });

  it("resolves the DM name from outlet context", async () => {
    mockFetchDMMessages.mockResolvedValue(emptyPage);
    render(
      <MemoryRouter initialEntries={["/chat/dm/dm-1"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "me-123",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [{ id: "dm-1", type: "1:1", name: "Juliane", participants: [] }],
                }}
              />
            }
          >
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId("chat-msg-header")).toHaveTextContent("Juliane");
  });

  // Header identity comes from the same sidebar payload the list uses, so these
  // also stand as evidence that no extra request is made per DM.
  const renderDMHeader = (dms: ChatOutletContext["dms"], dmId = "dm-1") => {
    mockFetchDMMessages.mockResolvedValue(emptyPage);
    return render(
      <MemoryRouter initialEntries={[`/chat/dm/${dmId}`]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{ currentUserId: "me-123", workspaceId: "workspace-1", channels: [], dms }}
              />
            }
          >
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
  };

  it("shows the counterpart name and avatar in the DM header", async () => {
    renderDMHeader([
      {
        id: "dm-1",
        type: "1:1",
        name: "Juliane Lino",
        participants: [],
        counterpart: {
          userId: "user-2",
          displayName: "Juliane Lino",
          avatarUrl: "/media/avatars/juliane.png",
        },
      },
    ]);

    const header = await screen.findByTestId("chat-msg-header");
    expect(header).toHaveTextContent("Juliane Lino");
    expect(header.querySelector("img")).toHaveAttribute("src", "/media/avatars/juliane.png");
    expect(mockFetchDMMessages).toHaveBeenCalledTimes(1);
  });

  it("shows initials in the DM header when there is no avatar", async () => {
    renderDMHeader([
      {
        id: "dm-1",
        type: "1:1",
        name: "Juliane Lino",
        participants: [],
        counterpart: { userId: "user-2", displayName: "Juliane Lino" },
      },
    ]);

    const header = await screen.findByTestId("chat-msg-header");
    expect(header.querySelector("img")?.getAttribute("src")).toMatch(/^data:image\/svg\+xml/);
    expect(header).toHaveTextContent("Juliane Lino");
  });

  it("falls back to initials when the DM header avatar fails to load", async () => {
    renderDMHeader([
      {
        id: "dm-1",
        type: "1:1",
        name: "Juliane Lino",
        participants: [],
        counterpart: { userId: "user-2", displayName: "Juliane Lino", avatarUrl: "/gone.png" },
      },
    ]);

    const header = await screen.findByTestId("chat-msg-header");
    fireEvent.error(header.querySelector("img") as HTMLImageElement);

    await waitFor(() =>
      expect(header.querySelector("img")?.getAttribute("src")).toMatch(/^data:image\/svg\+xml/),
    );
    expect(header).toHaveTextContent("Juliane Lino");
  });

  it("keeps the group DM header on its title with no avatar image", async () => {
    renderDMHeader(
      [{ id: "dm-grp", type: "group", name: "Equipe Infra", participants: [] }],
      "dm-grp",
    );

    const header = await screen.findByTestId("chat-msg-header");
    expect(header).toHaveTextContent("Equipe Infra");
    expect(header.querySelector("img")).toBeNull();
  });

  it("RF-24: wires the channel header call buttons to joinResourceCall with resource_kind channel", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    const joinResourceCall = vi.fn();
    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat/channel"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "me-123",
                  workspaceId: "workspace-1",
                  channels: [{ id: "geral", name: "geral", type: "public", canWrite: true }],
                  dms: [],
                  joinResourceCall,
                }}
              />
            }
          >
            <Route path=":id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    await userEvent.click(await screen.findByRole("button", { name: "Iniciar chamada" }));

    expect(joinResourceCall).toHaveBeenCalledExactlyOnceWith({
      kind: "channel",
      id: "geral",
      name: "geral",
    });
  });

  it("RF-24 follow-up: the channel header offers a single Chamada action, never separate Áudio/Vídeo", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat/channel"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "me-123",
                  workspaceId: "workspace-1",
                  channels: [{ id: "geral", name: "geral", type: "public", canWrite: true }],
                  dms: [],
                  joinResourceCall: vi.fn(),
                }}
              />
            }
          >
            <Route path=":id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByRole("button", { name: "Iniciar chamada" });
    expect(
      screen.queryByRole("button", { name: "Iniciar chamada de áudio" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Iniciar chamada de vídeo" }),
    ).not.toBeInTheDocument();
  });

  it("RF-24: wires the group header call buttons to joinResourceCall with resource_kind dm, never for a 1:1", async () => {
    mockFetchDMMessages.mockResolvedValue(emptyPage);
    const joinResourceCall = vi.fn();
    render(
      <MemoryRouter initialEntries={["/chat/dm/dm-grp"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "me-123",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [{ id: "dm-grp", type: "group", name: "Equipe Infra", participants: [] }],
                  joinResourceCall,
                }}
              />
            }
          >
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    await userEvent.click(await screen.findByRole("button", { name: "Iniciar chamada" }));

    expect(joinResourceCall).toHaveBeenCalledExactlyOnceWith({
      kind: "dm",
      id: "dm-grp",
      name: "Equipe Infra",
    });
  });

  it("RF-24: a 1:1 DM never offers joinResourceCall buttons even when the context provides it", async () => {
    mockFetchDMMessages.mockResolvedValue(emptyPage);
    const joinResourceCall = vi.fn();
    const startCall = vi.fn(() => true);
    render(
      <MemoryRouter initialEntries={["/chat/dm/dm-1"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "me-123",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [
                    {
                      id: "dm-1",
                      type: "1:1",
                      name: "Juliane",
                      participants: [],
                      counterpart: { userId: "user-1", displayName: "Juliane" },
                    },
                  ],
                  joinResourceCall,
                  startCall,
                }}
              />
            }
          >
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    await userEvent.click(await screen.findByRole("button", { name: "Iniciar chamada de áudio" }));

    expect(startCall).toHaveBeenCalledOnce();
    expect(joinResourceCall).not.toHaveBeenCalled();
  });

  // Issue #622 round 2 adversarial audit (section 9): a direct DM's
  // classification must come from the domain-authoritative `type` field,
  // never from "counterpart is present/absent" — a legacy or not-yet-
  // resolved counterpart is a real, reachable shape (see "names the control
  // after the conversation when no counterpart is known" above) and must
  // never be misread as a group, which would wrongly route it into the
  // resource-call flow.
  it("RF-24/#622: a 1:1 DM with a temporarily unresolved counterpart still never offers resource-call UI or discovery", async () => {
    mockFetchDMMessages.mockResolvedValue(emptyPage);
    const joinResourceCall = vi.fn();
    const getResourceCall = vi.fn(() => null);
    render(
      <MemoryRouter initialEntries={["/chat/dm/dm-1"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "me-123",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [
                    {
                      id: "dm-1",
                      type: "1:1",
                      name: "Juliane",
                      participants: [],
                      // counterpart deliberately omitted — a real shape for a
                      // legacy or not-yet-resolved 1:1 DM.
                    },
                  ],
                  joinResourceCall,
                  getResourceCall,
                }}
              />
            }
          >
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByTestId("chat-msg-header");
    expect(screen.queryByRole("button", { name: "Iniciar chamada" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Entrar na chamada" })).not.toBeInTheDocument();
    expect(screen.queryByText("Chamada ativa")).not.toBeInTheDocument();
    expect(getResourceCall).not.toHaveBeenCalled();
    expect(joinResourceCall).not.toHaveBeenCalled();
  });

  it("colours the header fallback deterministically from the counterpart id, matching the sidebar", async () => {
    const dmWithUser = (id: string, userId: string) => ({
      id,
      type: "1:1" as const,
      name: "Jane Doe",
      participants: [],
      counterpart: { userId, displayName: "Jane Doe" },
    });

    // Same user id → same colour class, across two separate conversations.
    renderDMHeader([dmWithUser("dm-1", "user-42")], "dm-1");
    const first = await screen.findByTestId("chat-msg-header");
    const firstAvatar = first.querySelector(".chat-msg-area__header-avatar");
    const colorClass = Array.from(firstAvatar?.classList ?? []).find((c) =>
      c.startsWith("chat-msg-area__header-avatar--"),
    );
    expect(colorClass).toBeTruthy();

    cleanup();
    renderDMHeader([dmWithUser("dm-2", "user-42")], "dm-2");
    const second = await screen.findByTestId("chat-msg-header");
    const secondAvatar = second.querySelector(".chat-msg-area__header-avatar");
    expect(Array.from(secondAvatar?.classList ?? [])).toContain(colorClass);

    // The same colour function the sidebar uses drives it.
    expect(colorClass).toBe(`chat-msg-area__header-avatar--${avatarColorFor("user-42")}`);
  });

  // The src-swap tests keep the SAME HeaderDM instance mounted and change only
  // the avatar URL, which is exactly what a naive `useState(false)` for the
  // failed flag gets wrong: after the first image errors, the flag would stay
  // true and block a subsequently valid image. Tracking the failed URL instead
  // lets a new src try again.
  const dmWith = (avatarUrl?: string, name = "Juliane Lino") => ({
    id: "dm-1",
    type: "1:1" as const,
    name,
    participants: [],
    counterpart: { userId: "user-2", displayName: name, avatarUrl },
  });

  const renderHeaderCtx = (avatarUrl?: string, name?: string) => {
    mockFetchDMMessages.mockResolvedValue(emptyPage);
    const ctx: ChatOutletContext = {
      currentUserId: "me-123",
      workspaceId: "workspace-1",
      channels: [],
      dms: [dmWith(avatarUrl, name)],
    };
    return render(
      <MemoryRouter initialEntries={["/chat/dm/dm-1"]}>
        <Routes>
          <Route path="/chat" element={<ParentWithContext ctx={ctx} />}>
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
  };

  const rerenderHeaderCtx = (
    rerender: ReturnType<typeof renderHeaderCtx>["rerender"],
    avatarUrl?: string,
    name?: string,
  ) => {
    const ctx: ChatOutletContext = {
      currentUserId: "me-123",
      workspaceId: "workspace-1",
      channels: [],
      dms: [dmWith(avatarUrl, name)],
    };
    rerender(
      <MemoryRouter initialEntries={["/chat/dm/dm-1"]}>
        <Routes>
          <Route path="/chat" element={<ParentWithContext ctx={ctx} />}>
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
  };

  it("header A → B → A: a failed A is retried after navigating to B and back", async () => {
    const { rerender } = renderHeaderCtx("/avatar-a.png");
    const header = await screen.findByTestId("chat-msg-header");

    // A fails → initials fallback.
    expect(header.querySelector("img")).toHaveAttribute("src", "/avatar-a.png");
    fireEvent.error(header.querySelector("img") as HTMLImageElement);
    await waitFor(() =>
      expect(header.querySelector("img")?.getAttribute("src")).toMatch(/^data:image\/svg\+xml/),
    );
    expect(header).toHaveTextContent("Juliane Lino");

    // Navigate to B (same header instance) → B renders.
    rerenderHeaderCtx(rerender, "/avatar-b.png");
    await waitFor(() =>
      expect(header.querySelector("img")).toHaveAttribute("src", "/avatar-b.png"),
    );

    // Back to A → A must be tried again, not stuck on the earlier failure.
    rerenderHeaderCtx(rerender, "/avatar-a.png");
    await waitFor(() =>
      expect(header.querySelector("img")).toHaveAttribute("src", "/avatar-a.png"),
    );
  });

  it("keeps the header in fallback while the same failed src is retried", async () => {
    const { rerender } = renderHeaderCtx("/avatar-a.png");
    const header = await screen.findByTestId("chat-msg-header");
    fireEvent.error(header.querySelector("img") as HTMLImageElement);
    await waitFor(() =>
      expect(header.querySelector("img")?.getAttribute("src")).toMatch(/^data:image\/svg\+xml/),
    );

    // Re-render with the identical failed URL: no new attempt, stays initials.
    rerenderHeaderCtx(rerender, "/avatar-a.png");
    expect(header.querySelector("img")?.getAttribute("src")).toMatch(/^data:image\/svg\+xml/);
    expect(header).toHaveTextContent("Juliane Lino");
  });

  it("falls back in the header when a valid avatar is replaced by an absent one", async () => {
    const { rerender } = renderHeaderCtx("/avatar-a.png");
    const header = await screen.findByTestId("chat-msg-header");
    expect(header.querySelector("img")).toHaveAttribute("src", "/avatar-a.png");

    rerenderHeaderCtx(rerender, undefined);
    await waitFor(() =>
      expect(header.querySelector("img")?.getAttribute("src")).toMatch(/^data:image\/svg\+xml/),
    );
    expect(header).toHaveTextContent("Juliane Lino");
  });

  it("shows B's avatar and name even when A and B share a name but differ by URL", async () => {
    const { rerender } = renderHeaderCtx("/avatar-a.png", "Ana");
    const header = await screen.findByTestId("chat-msg-header");
    fireEvent.error(header.querySelector("img") as HTMLImageElement);
    await waitFor(() =>
      expect(header.querySelector("img")?.getAttribute("src")).toMatch(/^data:image\/svg\+xml/),
    );

    rerenderHeaderCtx(rerender, "/avatar-b.png", "Ana");
    const image = await waitFor(() => {
      const img = header.querySelector("img");
      expect(img).not.toBeNull();
      return img as HTMLImageElement;
    });
    expect(image).toHaveAttribute("src", "/avatar-b.png");
    expect(header).toHaveTextContent("Ana");
  });

  it("renders the chat message area container", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    renderChannelArea();

    expect(await screen.findByTestId("chat-message-area")).toBeInTheDocument();
  });

  it("renders DM area container", async () => {
    mockFetchDMMessages.mockResolvedValue(emptyPage);
    renderDMArea();

    expect(await screen.findByTestId("chat-message-area")).toBeInTheDocument();
  });
});

// ── #642 active resource call bar ──────────────────────────────────────────────

function makeResourceCall(overrides: Partial<Call> = {}): Call {
  return {
    call_id: "call-1",
    request_id: "req-1",
    caller_id: "user-an",
    callee_id: "",
    target_type: "channel",
    target_id: "geral",
    call_type: "audio",
    status: "active",
    version: 1,
    created_at: "2024-01-01T12:00:00.000Z",
    occurred_at: "2024-01-01T12:05:00.000Z",
    expires_at: "2024-01-01T13:00:00.000Z",
    ...overrides,
  };
}

function resourceCallSession(overrides: Partial<ActiveResourceCallSession> = {}) {
  const session: ActiveResourceCallSession = {
    // Matches makeResourceCall()'s own defaults — this is exactly what
    // CallSessionProvider's resourcePresentationCall would carry once it
    // proves the call_id match (issue #642 review, blocker 2).
    callId: "call-1",
    startedAt: "2024-01-01T12:00:00.000Z",
    participants: [{ identity: "user-jl", displayName: "Juliane Lino" } as never],
    localId: "user-an",
    localName: "Álvaro Neto (você)",
    localInitials: "AN",
    activeSpeakerId: null,
    microphoneEnabled: true,
    microphonePending: false,
    onToggleMicrophone: vi.fn(),
    onLeave: vi.fn(),
    onOpenFullCall: vi.fn(),
    ...overrides,
  };
  return session;
}

describe("ChatMessageArea — #642 active resource call bar", () => {
  it("shows the bar when participating in the current channel's resource call, with title/timer/count", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    const call = makeResourceCall();
    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [{ id: "geral", name: "geral", type: "public", canWrite: true }],
                  dms: [],
                  getResourceCall: () => call,
                  isParticipatingIn: () => true,
                  resourceCallSession: resourceCallSession(),
                }}
              />
            }
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    const bar = await screen.findByTestId("active-resource-call-bar");
    expect(bar).toHaveTextContent("Chamada de voz — #geral");
    expect(bar).toHaveTextContent("2 participantes");
  });

  it("shows the bar in 'available' mode when not participating in a resource call", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    const call = makeResourceCall();
    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [{ id: "geral", name: "geral", type: "public", canWrite: true }],
                  dms: [],
                  getResourceCall: () => call,
                  isParticipatingIn: () => false,
                }}
              />
            }
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    const bar = await screen.findByTestId("active-resource-call-bar");
    expect(bar).toHaveTextContent("Chamada de voz — #geral");
    // Should have join button but no mute/leave controls
    expect(within(bar).getByRole("button", { name: "Entrar na chamada" })).toBeInTheDocument();
    expect(within(bar).queryByRole("button", { name: /Mutar/ })).not.toBeInTheDocument();

    // Header should not duplicate "Entrar na chamada"
    const header = screen.getByTestId("chat-msg-header");
    expect(
      within(header).queryByRole("button", { name: "Entrar na chamada" }),
    ).not.toBeInTheDocument();
  });

  it("keeps an available call visible but disables join when joinResourceCall is unavailable", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [{ id: "geral", name: "geral", type: "public", canWrite: true }],
                  dms: [],
                  getResourceCall: () => makeResourceCall(),
                  isParticipatingIn: () => false,
                  joinResourceCall: undefined,
                }}
              />
            }
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    const bar = await screen.findByTestId("active-resource-call-bar");
    expect(within(bar).getByRole("button", { name: "Entrar na chamada" })).toBeDisabled();
    const header = screen.getByTestId("chat-msg-header");
    expect(
      within(header).queryByRole("button", { name: "Entrar na chamada" }),
    ).not.toBeInTheDocument();
    expect(
      within(header).queryByRole("button", { name: "Iniciar chamada" }),
    ).not.toBeInTheDocument();
  });

  it("shows no bar when participating in a DIFFERENT resource target and this target has no active call", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [
                    { id: "geral", name: "geral", type: "public", canWrite: true },
                    { id: "outro", name: "outro", type: "public", canWrite: true },
                  ],
                  dms: [],
                  getResourceCall: () => null, // no call in "geral"
                  // Mirrors ChatShell's real isParticipatingIn semantics: true
                  // only for the exact target the user is in — "outro", not
                  // "geral", the one this view has open.
                  isParticipatingIn: (_kind, id) => id === "outro",
                  resourceCallSession: resourceCallSession(),
                }}
              />
            }
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByTestId("chat-msg-header");
    expect(screen.queryByTestId("active-resource-call-bar")).not.toBeInTheDocument();
  });

  it("never shows the bar for a direct 1:1 DM, even if resourceCallSession is somehow present", async () => {
    mockFetchDMMessages.mockResolvedValue(emptyPage);
    render(
      <MemoryRouter initialEntries={["/chat/dm/dm-1"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [
                    {
                      id: "dm-1",
                      type: "1:1",
                      name: "Juliane",
                      participants: [],
                      counterpart: { userId: "user-jl", displayName: "Juliane" },
                    },
                  ],
                  isParticipatingIn: () => true,
                  resourceCallSession: resourceCallSession(),
                }}
              />
            }
          >
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByTestId("chat-msg-header");
    expect(screen.queryByTestId("active-resource-call-bar")).not.toBeInTheDocument();
  });

  it("uses the group's bare name (no #) when participating in a group DM's resource call", async () => {
    mockFetchDMMessages.mockResolvedValue(emptyPage);
    render(
      <MemoryRouter initialEntries={["/chat/dm/grupo-1"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [{ id: "grupo-1", type: "group", name: "Infra Squad", participants: [] }],
                  getResourceCall: () =>
                    makeResourceCall({ target_type: "dm", target_id: "grupo-1" }),
                  isParticipatingIn: () => true,
                  resourceCallSession: resourceCallSession(),
                }}
              />
            }
          >
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    const bar = await screen.findByTestId("active-resource-call-bar");
    expect(bar).toHaveTextContent("Chamada de voz — Infra Squad");
    expect(bar).not.toHaveTextContent("#Infra Squad");
  });

  it("shows an available group-DM call to an outsider without duplicating join in the header", async () => {
    mockFetchDMMessages.mockResolvedValue(emptyPage);
    render(
      <MemoryRouter initialEntries={["/chat/dm/grupo-1"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [{ id: "grupo-1", type: "group", name: "Infra Squad", participants: [] }],
                  getResourceCall: () =>
                    makeResourceCall({ target_type: "dm", target_id: "grupo-1" }),
                  isParticipatingIn: () => false,
                  joinResourceCall: vi.fn(),
                }}
              />
            }
          >
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    const bar = await screen.findByTestId("active-resource-call-bar");
    expect(bar).toHaveTextContent("Chamada de voz — Infra Squad");
    expect(bar).not.toHaveTextContent("#Infra Squad");
    expect(within(bar).getByRole("button", { name: "Entrar na chamada" })).toBeInTheDocument();
    expect(
      within(screen.getByTestId("chat-msg-header")).queryByRole("button", {
        name: "Entrar na chamada",
      }),
    ).not.toBeInTheDocument();
  });

  it("includes #<name> in the title when participating in a channel's resource call", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    render(
      <MemoryRouter initialEntries={["/chat/channel/infraestrutura"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [
                    {
                      id: "infraestrutura",
                      name: "infraestrutura",
                      type: "public",
                      canWrite: true,
                    },
                  ],
                  dms: [],
                  getResourceCall: () => makeResourceCall({ target_id: "infraestrutura" }),
                  isParticipatingIn: () => true,
                  resourceCallSession: resourceCallSession(),
                }}
              />
            }
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    const bar = await screen.findByTestId("active-resource-call-bar");
    expect(bar).toHaveTextContent("Chamada de voz — #infraestrutura");
  });

  it("wires the bar's leave button to ctx.resourceCallSession.onLeave", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    const onLeave = vi.fn();
    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [{ id: "geral", name: "geral", type: "public", canWrite: true }],
                  dms: [],
                  getResourceCall: () => makeResourceCall(),
                  isParticipatingIn: () => true,
                  resourceCallSession: resourceCallSession({ onLeave }),
                }}
              />
            }
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByTestId("active-resource-call-bar");
    fireEvent.click(screen.getByRole("button", { name: /Sair/ }));
    expect(onLeave).toHaveBeenCalledOnce();
  });

  it("wires the bar's mute button to ctx.resourceCallSession.onToggleMicrophone", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    const onToggleMicrophone = vi.fn();
    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [{ id: "geral", name: "geral", type: "public", canWrite: true }],
                  dms: [],
                  getResourceCall: () => makeResourceCall(),
                  isParticipatingIn: () => true,
                  resourceCallSession: resourceCallSession({ onToggleMicrophone }),
                }}
              />
            }
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByTestId("active-resource-call-bar");
    fireEvent.click(screen.getByRole("button", { name: "Mutar microfone" }));
    expect(onToggleMicrophone).toHaveBeenCalledOnce();
  });

  it("wires the bar's main area to ctx.resourceCallSession.onOpenFullCall", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    const onOpenFullCall = vi.fn();
    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [{ id: "geral", name: "geral", type: "public", canWrite: true }],
                  dms: [],
                  getResourceCall: () => makeResourceCall(),
                  isParticipatingIn: () => true,
                  resourceCallSession: resourceCallSession({ onOpenFullCall }),
                }}
              />
            }
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    const bar = await screen.findByTestId("active-resource-call-bar");
    fireEvent.click(within(bar).getByRole("button", { name: /Abrir chamada/ }));
    expect(onOpenFullCall).toHaveBeenCalledOnce();
  });

  it("never renders the chamada.html search bar as part of this feature", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [{ id: "geral", name: "geral", type: "public", canWrite: true }],
                  dms: [],
                  getResourceCall: () => makeResourceCall(),
                  isParticipatingIn: () => true,
                  resourceCallSession: resourceCallSession(),
                }}
              />
            }
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByTestId("active-resource-call-bar");
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
    expect(document.querySelector(".voicebanner input")).toBeNull();
  });

  it("never renders the bar if discovery is terminal (not active), even if participatingHere is true (issue #657)", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    const terminalCall = makeResourceCall({ status: "ended" });
    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [{ id: "geral", name: "geral", type: "public", canWrite: true }],
                  dms: [],
                  getResourceCall: () => terminalCall,
                  isParticipatingIn: () => true, // Still converging
                  resourceCallSession: resourceCallSession(),
                }}
              />
            }
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByTestId("chat-msg-header");
    expect(screen.queryByTestId("active-resource-call-bar")).not.toBeInTheDocument();
  });

  it("removes the bar when the same view converges from an active call to an ended call", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    let call = makeResourceCall();
    const view = () => (
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [{ id: "geral", name: "geral", type: "public", canWrite: true }],
                  dms: [],
                  getResourceCall: () => call,
                  isParticipatingIn: () => false,
                  joinResourceCall: vi.fn(),
                }}
              />
            }
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>
    );
    const { rerender } = render(view());
    expect(await screen.findByTestId("active-resource-call-bar")).toBeInTheDocument();

    call = makeResourceCall({ status: "ended" });
    rerender(view());

    await waitFor(() =>
      expect(screen.queryByTestId("active-resource-call-bar")).not.toBeInTheDocument(),
    );
  });

  it("passes exact callId to joinResourceCall for an outsider joining an available call", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    const joinResourceCall = vi.fn();
    const call = makeResourceCall({ call_id: "exact-call-123" });
    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [{ id: "geral", name: "geral", type: "public", canWrite: true }],
                  dms: [],
                  getResourceCall: () => call,
                  isParticipatingIn: () => false,
                  joinResourceCall,
                }}
              />
            }
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    const bar = await screen.findByTestId("active-resource-call-bar");
    fireEvent.click(within(bar).getByRole("button", { name: "Entrar na chamada" }));
    expect(joinResourceCall).toHaveBeenCalledWith({
      kind: "channel",
      id: "geral",
      name: "geral",
      callId: "exact-call-123",
    });
  });

  it("shows participating-info when participating but resourceCallSession is undefined", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [{ id: "geral", name: "geral", type: "public", canWrite: true }],
                  dms: [],
                  getResourceCall: () => makeResourceCall(),
                  isParticipatingIn: () => true,
                  resourceCallSession: undefined, // Missing local session
                }}
              />
            }
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    const bar = await screen.findByTestId("active-resource-call-bar");
    expect(bar).toHaveTextContent("Chamada de voz — #geral");
    // Controls should not exist
    expect(
      within(bar).queryByRole("button", { name: "Entrar na chamada" }),
    ).not.toBeInTheDocument();
    expect(within(bar).queryByRole("button", { name: /Mutar/ })).not.toBeInTheDocument();
    expect(within(bar).queryByRole("button", { name: /Sair/ })).not.toBeInTheDocument();
  });
});

// ── #673: icon call controls (channel/group + DM) ───────────────────────────

describe("ChatMessageArea — #673 icon call controls", () => {
  it("channel header: no visible 'Chamada' text, an accessible icon button preserves the join callback", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    const onCall = vi.fn();
    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [{ id: "geral", name: "geral", type: "public", canWrite: true }],
                  dms: [],
                  getResourceCall: () => null,
                  isParticipatingIn: () => false,
                  joinResourceCall: () => onCall(),
                }}
              />
            }
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    const header = await screen.findByTestId("chat-msg-header");
    expect(within(header).queryByText("Chamada")).not.toBeInTheDocument();
    const button = within(header).getByRole("button", { name: "Iniciar chamada" });
    expect(button.tagName).toBe("BUTTON");
    fireEvent.click(button);
    expect(onCall).toHaveBeenCalledOnce();
  });

  it("DM header: no visible 'Áudio'/'Vídeo' text, two separate icon buttons each fire only their own call type", async () => {
    mockFetchDMMessages.mockResolvedValue(emptyPage);
    const startCall = vi.fn(() => true);
    render(
      <MemoryRouter initialEntries={["/chat/dm/dm-1"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [
                    {
                      id: "dm-1",
                      type: "1:1",
                      name: "Juliane",
                      participants: [],
                      counterpart: { userId: "user-jl", displayName: "Juliane" },
                    },
                  ],
                  startCall,
                }}
              />
            }
          >
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    const header = await screen.findByTestId("chat-msg-header");
    expect(within(header).queryByText("Áudio")).not.toBeInTheDocument();
    expect(within(header).queryByText("Vídeo")).not.toBeInTheDocument();

    const audioBtn = within(header).getByRole("button", { name: "Iniciar chamada de áudio" });
    const videoBtn = within(header).getByRole("button", { name: "Iniciar chamada de vídeo" });
    expect(audioBtn.tagName).toBe("BUTTON");
    expect(videoBtn.tagName).toBe("BUTTON");

    fireEvent.click(audioBtn);
    expect(startCall).toHaveBeenNthCalledWith(1, "user-jl", "audio");
    fireEvent.click(videoBtn);
    expect(startCall).toHaveBeenNthCalledWith(2, "user-jl", "video");
    expect(startCall).toHaveBeenCalledTimes(2);
  });
});

// ── #673: active direct 1:1 call bar ────────────────────────────────────────

function directCallSession(overrides: Partial<ActiveDirectCallSession> = {}) {
  const session: ActiveDirectCallSession = {
    callId: "direct-call-1",
    startedAt: "2024-01-01T12:00:00.000Z",
    callType: "audio",
    peerUserId: "user-jl",
    microphoneEnabled: true,
    microphonePending: false,
    onToggleMicrophone: vi.fn(),
    onLeave: vi.fn(),
    onOpenFullCall: vi.fn(),
    ...overrides,
  };
  return session;
}

const directDM = {
  id: "dm-1",
  type: "1:1" as const,
  name: "Juliane",
  participants: [],
  counterpart: { userId: "user-jl", displayName: "Juliane Lino", avatarUrl: "/avatar.png" },
};

describe("ChatMessageArea — #673 active direct call bar", () => {
  it("shows the bar for an active direct call matching this DM's own counterpart", async () => {
    mockFetchDMMessages.mockResolvedValue(emptyPage);
    render(
      <MemoryRouter initialEntries={["/chat/dm/dm-1"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [directDM],
                  directCallSession: directCallSession(),
                }}
              />
            }
          >
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    const bar = await screen.findByTestId("active-direct-call-bar");
    expect(bar).toHaveTextContent("Chamada de voz — Juliane Lino");

    // The header suppresses its own call actions once the bar takes over.
    const header = screen.getByTestId("chat-msg-header");
    expect(
      within(header).queryByRole("button", { name: /Iniciar chamada/ }),
    ).not.toBeInTheDocument();
  });

  it('shows "Chamada de vídeo" for a video call type', async () => {
    mockFetchDMMessages.mockResolvedValue(emptyPage);
    render(
      <MemoryRouter initialEntries={["/chat/dm/dm-1"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [directDM],
                  directCallSession: directCallSession({ callType: "video" }),
                }}
              />
            }
          >
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    const bar = await screen.findByTestId("active-direct-call-bar");
    expect(bar).toHaveTextContent("Chamada de vídeo — Juliane Lino");
  });

  it("never shows the bar for a DIFFERENT open DM, even when a direct call session is present", async () => {
    mockFetchDMMessages.mockResolvedValue(emptyPage);
    render(
      <MemoryRouter initialEntries={["/chat/dm/dm-other"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [
                    directDM,
                    {
                      id: "dm-other",
                      type: "1:1" as const,
                      name: "Outra Pessoa",
                      participants: [],
                      counterpart: { userId: "user-other", displayName: "Outra Pessoa" },
                    },
                  ],
                  // The session's peerUserId ("user-jl") does not match this
                  // DM's own counterpart ("user-other") — a call belonging
                  // to a different 1:1 must never render here.
                  directCallSession: directCallSession(),
                }}
              />
            }
          >
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByTestId("chat-msg-header");
    expect(screen.queryByTestId("active-direct-call-bar")).not.toBeInTheDocument();
  });

  it("never shows the bar for a group DM, even if a directCallSession is somehow present", async () => {
    mockFetchDMMessages.mockResolvedValue(emptyPage);
    render(
      <MemoryRouter initialEntries={["/chat/dm/dm-grp"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [{ id: "dm-grp", type: "group", name: "Equipe Infra", participants: [] }],
                  directCallSession: directCallSession(),
                }}
              />
            }
          >
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByTestId("chat-msg-header");
    expect(screen.queryByTestId("active-direct-call-bar")).not.toBeInTheDocument();
  });

  it("never shows the bar for a channel, even if a directCallSession is somehow present", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [{ id: "geral", name: "geral", type: "public", canWrite: true }],
                  dms: [],
                  directCallSession: directCallSession(),
                }}
              />
            }
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByTestId("chat-msg-header");
    expect(screen.queryByTestId("active-direct-call-bar")).not.toBeInTheDocument();
  });

  it("shows no bar when directCallSession is absent (e.g. only ringing — IncomingCallPopup owns that surface)", async () => {
    mockFetchDMMessages.mockResolvedValue(emptyPage);
    render(
      <MemoryRouter initialEntries={["/chat/dm/dm-1"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [directDM],
                  directCallSession: undefined,
                }}
              />
            }
          >
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByTestId("chat-msg-header");
    expect(screen.queryByTestId("active-direct-call-bar")).not.toBeInTheDocument();
  });

  it("wires the bar's leave button to ctx.directCallSession.onLeave", async () => {
    mockFetchDMMessages.mockResolvedValue(emptyPage);
    const onLeave = vi.fn();
    render(
      <MemoryRouter initialEntries={["/chat/dm/dm-1"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [directDM],
                  directCallSession: directCallSession({ onLeave }),
                }}
              />
            }
          >
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    const bar = await screen.findByTestId("active-direct-call-bar");
    fireEvent.click(within(bar).getByRole("button", { name: /Sair/ }));
    expect(onLeave).toHaveBeenCalledOnce();
  });

  it("wires the bar's mute button to ctx.directCallSession.onToggleMicrophone and reflects the real mic state", async () => {
    mockFetchDMMessages.mockResolvedValue(emptyPage);
    const onToggleMicrophone = vi.fn();
    render(
      <MemoryRouter initialEntries={["/chat/dm/dm-1"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [directDM],
                  directCallSession: directCallSession({
                    onToggleMicrophone,
                    microphoneEnabled: false,
                  }),
                }}
              />
            }
          >
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    const bar = await screen.findByTestId("active-direct-call-bar");
    const muteButton = within(bar).getByRole("button", { name: "Ativar microfone" });
    fireEvent.click(muteButton);
    expect(onToggleMicrophone).toHaveBeenCalledOnce();
  });

  it("wires the bar's main area to ctx.directCallSession.onOpenFullCall", async () => {
    mockFetchDMMessages.mockResolvedValue(emptyPage);
    const onOpenFullCall = vi.fn();
    render(
      <MemoryRouter initialEntries={["/chat/dm/dm-1"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [directDM],
                  directCallSession: directCallSession({ onOpenFullCall }),
                }}
              />
            }
          >
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    const bar = await screen.findByTestId("active-direct-call-bar");
    fireEvent.click(within(bar).getByRole("button", { name: /Abrir chamada/ }));
    expect(onOpenFullCall).toHaveBeenCalledOnce();
  });

  it("re-render/navigation away and back reuses the same bar — never duplicated", async () => {
    mockFetchDMMessages.mockResolvedValue(emptyPage);
    const { rerender } = render(
      <MemoryRouter initialEntries={["/chat/dm/dm-1"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [directDM],
                  directCallSession: directCallSession(),
                }}
              />
            }
          >
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByTestId("active-direct-call-bar");

    rerender(
      <MemoryRouter initialEntries={["/chat/dm/dm-1"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "user-an",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [directDM],
                  directCallSession: directCallSession(),
                }}
              />
            }
          >
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getAllByTestId("active-direct-call-bar")).toHaveLength(1);
  });
});

// ── Loading state ─────────────────────────────────────────────────────────────

describe("ChatMessageArea — loading state", () => {
  it("shows loading skeleton while messages are fetching", async () => {
    let resolve: (p: MessagePage) => void;
    mockFetchChannelMessages.mockReturnValue(new Promise((r) => (resolve = r)));
    renderChannelArea();

    // Before promise resolves, skeleton should be visible.
    expect(await screen.findByRole("status", { name: /carregando/i })).toBeInTheDocument();

    resolve!(emptyPage);
  });

  it("loading state disables composer", async () => {
    let resolve: (p: MessagePage) => void;
    mockFetchChannelMessages.mockReturnValue(new Promise((r) => (resolve = r)));
    renderChannelArea();

    const input = await screen.findByTestId("chat-composer-input");
    expect(input).toHaveAttribute("aria-disabled", "true");

    resolve!(emptyPage);
  });
});

// ── Error state ───────────────────────────────────────────────────────────────

describe("ChatMessageArea — error state", () => {
  it("shows error state when API fails", async () => {
    mockFetchChannelMessages.mockRejectedValue(new Error("network error"));
    renderChannelArea();

    await waitFor(() => {
      expect(screen.getByTestId("chat-msg-error")).toBeInTheDocument();
    });
  });

  it("error state shows retry button", async () => {
    mockFetchChannelMessages.mockRejectedValue(new Error("network error"));
    renderChannelArea();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /tentar novamente/i })).toBeInTheDocument();
    });
  });

  it("retry button triggers reload", async () => {
    const user = userEvent.setup();
    mockFetchChannelMessages.mockRejectedValueOnce(new Error("fail")).mockResolvedValue(emptyPage);

    renderChannelArea();

    const retryBtn = await screen.findByRole("button", { name: /tentar novamente/i });
    await user.click(retryBtn);

    await waitFor(() => {
      expect(mockFetchChannelMessages).toHaveBeenCalledTimes(2);
    });
  });

  // Issue #475: the backend answers a non-member with the same
  // non-enumerating 404 it uses for an id that does not exist at all (see
  // chat-service's mapServiceError) — this is that response reaching the
  // client, distinct from the generic network/5xx failure covered above.
  it("inaccessible channel route shows the access-denied state, leaks nothing, and 'voltar' navigates to /chat", async () => {
    mockFetchChannelMessages.mockRejectedValue(new ApiRequestError(404, "not_found", "not found"));
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/chat/channel/private-target"]}>
        <Routes>
          <Route path="/chat/channel/:id" element={<ChatMessageArea kind="channel" />} />
          <Route path="/chat" element={<div data-testid="chat-index" />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId("chat-msg-access-denied")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: /você não tem acesso a esta conversa/i }),
    ).toBeInTheDocument();
    // Nothing from the old generic-error UX, and nothing that could enumerate
    // or otherwise expose the conversation this reader cannot see into.
    expect(screen.queryByTestId("chat-msg-error")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /tentar novamente/i })).not.toBeInTheDocument();
    expect(screen.queryByTestId("chat-msg-header")).not.toBeInTheDocument();
    expect(screen.queryByTestId("chat-composer-input")).not.toBeInTheDocument();
    expect(screen.queryByText("private-target")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /voltar para minhas conversas/i }));
    expect(await screen.findByTestId("chat-index")).toBeInTheDocument();
  });

  it("inaccessible DM route shows the access-denied state, not a generic error", async () => {
    mockFetchDMMessages.mockRejectedValue(new ApiRequestError(404, "not_found", "not found"));
    renderDMArea("dm-private-target");

    expect(await screen.findByTestId("chat-msg-access-denied")).toBeInTheDocument();
    expect(screen.queryByTestId("chat-msg-error")).not.toBeInTheDocument();
    expect(screen.queryByTestId("chat-composer-input")).not.toBeInTheDocument();
    expect(screen.queryByText("dm-private-target")).not.toBeInTheDocument();
  });

  it("shows a discreet realtime instability banner without technical details", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    const sensitiveError = "HTTP 429 " + "tok" + "en=" + "sec" + "ret payload=body";
    mockFetchChannelMessage.mockRejectedValue(new Error(sensitiveError));
    renderChannelArea("geral");

    await screen.findByTestId("chat-msg-empty");

    act(() => {
      wsMockState.capturedWSMessageCreated?.({
        type: "message.created",
        schema_version: 1,
        workspace_id: "ws-1",
        target_type: "channel",
        target_id: "geral",
        message_id: "msg-realtime-fallback",
        event_id: "evt-1",
        created_at: new Date().toISOString(),
      });
    });

    const banner = await screen.findByTestId("chat-realtime-error");
    expect(banner).toHaveTextContent("Conexão em tempo real instável. Tentando reconectar...");
    expect(banner).not.toHaveTextContent("tok" + "en=" + "sec" + "ret");
    expect(banner).not.toHaveTextContent("payload=body");
  });
});

// ── Issue #947: the connection notice and an owed reconciliation (CQ947-R2-04) ─

describe("ChatMessageArea — the connection notice while a reconciliation is owed", () => {
  const subscribed = () =>
    act(() =>
      wsMockState.capturedSubscribed?.({
        type: "subscribed",
        operation: "subscribe",
        target_type: "channel",
        target_id: "geral",
      }),
    );

  it("keeps one notice through a reconnect, and clears it only once a catch-up lands", async () => {
    mockFetchChannelMessages.mockResolvedValueOnce(emptyPage);
    renderChannelArea("geral");
    await screen.findByTestId("chat-msg-empty");
    mockFetchChannelMessages.mockRejectedValue(new Error("503"));

    subscribed();
    expect(await screen.findByTestId("chat-realtime-error")).toBeInTheDocument();

    // A healthy subscription clears the realtime failure, not the owed read.
    subscribed();
    await waitFor(() => expect(mockFetchChannelMessages).toHaveBeenCalledTimes(3));
    expect(screen.getAllByTestId("chat-realtime-error")).toHaveLength(1);

    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    subscribed();
    await waitFor(() => expect(screen.queryByTestId("chat-realtime-error")).toBeNull());
  });
});

// ── Empty state ───────────────────────────────────────────────────────────────

describe("ChatMessageArea — empty state", () => {
  it("shows empty state for channel with no messages", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    renderChannelArea("geral");

    const empty = await screen.findByTestId("chat-msg-empty");
    expect(empty).toBeInTheDocument();
  });

  it("shows empty state for DM with no messages", async () => {
    mockFetchDMMessages.mockResolvedValue(emptyPage);
    renderDMArea("dm-juliane");

    const empty = await screen.findByTestId("chat-msg-empty");
    expect(empty).toBeInTheDocument();
  });
});

// ── Message list ──────────────────────────────────────────────────────────────

describe("ChatMessageArea — message list", () => {
  it("shows one hover menu with three recent emojis and no persistent add button", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "m1" }), makeMessage({ id: "m2" })]),
    );
    renderChannelAreaForUser();
    const bubbles = await screen.findAllByTestId("chat-msg-bubble");

    expect(screen.queryByRole("button", { name: "Mais reações" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Adicionar reação" })).not.toBeInTheDocument();
    fireEvent.mouseEnter(bubbles[0]);

    expect(screen.getAllByRole("button", { name: /Reagir rapidamente com/ })).toHaveLength(3);
    expect(screen.getByRole("button", { name: "Responder" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Mais reações" })).toBeVisible();
    fireEvent.mouseEnter(bubbles[1]);
    expect(screen.getAllByRole("button", { name: "Mais reações" })).toHaveLength(1);
    fireEvent.mouseLeave(bubbles[1]);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Mais reações" })).not.toBeInTheDocument(),
    );
  });

  it("keeps the grouped message hover menu active when the pointer moves onto its toolbar", async () => {
    const user = userEvent.setup();
    const sameMinute = "2024-01-15T10:04";
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "m1",
          senderId: "user-alice",
          senderDisplayName: "Alice",
          bodyText: "Primeira",
          createdAt: `${sameMinute}:10.000Z`,
        }),
        makeMessage({
          id: "m2",
          senderId: "user-alice",
          senderDisplayName: "Alice",
          bodyText: "Segunda",
          createdAt: `${sameMinute}:20.000Z`,
        }),
        makeMessage({
          id: "m3",
          senderId: "user-alice",
          senderDisplayName: "Alice",
          bodyText: "Terceira",
          createdAt: `${sameMinute}:30.000Z`,
        }),
      ]),
    );
    renderChannelAreaForUser();
    const bubbles = await screen.findAllByTestId("chat-msg-bubble");

    await user.hover(bubbles[1]);
    const toolbar = screen.getByRole("toolbar", { name: "Reagir à mensagem" });
    await user.hover(toolbar);

    expect(screen.getByRole("button", { name: "Mais reações" })).toBeVisible();
    expect(screen.getAllByRole("toolbar", { name: "Reagir à mensagem" })).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Reagir rapidamente com 👍" }));
    expect(wsMockState.toggleReaction).toHaveBeenCalledWith("m2", "👍");
    expect(wsMockState.toggleReaction).not.toHaveBeenCalledWith("m1", expect.any(String));
  });

  it("cleans up a pending hover-menu close timer on unmount", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage()]));
    const { unmount } = renderChannelAreaForUser();
    const bubble = await screen.findByTestId("chat-msg-bubble");
    vi.useFakeTimers();
    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");

    fireEvent.mouseEnter(bubble);
    fireEvent.mouseLeave(bubble);
    unmount();

    expect(clearTimeoutSpy).toHaveBeenCalled();
    clearTimeoutSpy.mockRestore();
  });

  it("reveals the reaction menu by keyboard focus and by a long press, not by a touch", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage()]));
    renderChannelAreaForUser();
    const bubble = await screen.findByTestId("chat-msg-bubble");

    fireEvent.focus(bubble);
    expect(screen.getByRole("button", { name: "Mais reações" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Responder" })).toBeVisible();
    fireEvent.blur(bubble, { relatedTarget: document.body });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Mais reações" })).not.toBeInTheDocument(),
    );

    // Issue #1152: a touch — which is also how every scroll starts — no longer
    // reveals the toolbar; holding the finger still does.
    vi.useFakeTimers();
    try {
      const text = within(bubble).getByText(makeMessage().bodyText);
      fireEvent.touchStart(bubble);
      fireEvent.pointerDown(text, { pointerType: "touch", pointerId: 1, isPrimary: true });
      expect(screen.queryByRole("button", { name: "Mais reações" })).not.toBeInTheDocument();
      act(() => vi.advanceTimersByTime(LONG_PRESS_MS));
      expect(screen.getByRole("button", { name: "Mais reações" })).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("puts the reader's own recent emoji first in the quick row", async () => {
    localStorage.setItem(
      "nchat_emoji_usage:me-123",
      JSON.stringify({
        v: 1,
        tone: 0,
        entries: [{ emoji: "🛑", count: 3, usedAt: 20 }],
      }),
    );
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage()]));
    renderChannelAreaForUser();
    const bubble = await screen.findByTestId("chat-msg-bubble");

    fireEvent.mouseEnter(bubble);

    const quick = screen
      .getAllByRole("button", { name: /^Reagir rapidamente com/ })
      .map((button) => button.getAttribute("aria-label"));
    // The reader's own history leads; the server's shortlist fills the rest.
    expect(quick[0]).toBe("Reagir rapidamente com 🛑");
    expect(quick).toHaveLength(3);
  });

  // One history, two surfaces: what the reader reacts with and what they type
  // into a message feed the same "Recentes" (issue #496).
  it("lends the same emoji history to the composer's picker", async () => {
    localStorage.setItem(
      "nchat_emoji_usage:me-123",
      JSON.stringify({ v: 1, tone: 0, entries: [{ emoji: "🛑", count: 3, usedAt: 20 }] }),
    );
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage()]));
    renderChannelAreaForUser();

    await userEvent.click(await screen.findByTestId("toolbar-emoji-btn"));
    const picker = await screen.findByTestId("toolbar-emoji-picker");
    await within(picker).findByRole("searchbox", { name: "Buscar emoji" });

    // The history tab is offered at all, and it opens on the emoji the reader
    // reacted with — which only this conversation's own usage could supply.
    expect(within(picker).getByRole("tab", { name: "Recentes" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(within(picker).getAllByRole("button", { name: "sinal de pare" })).not.toHaveLength(0);
  });

  it("ignores a corrupted local emoji preference instead of losing the quick row", async () => {
    localStorage.setItem("nchat_emoji_usage:me-123", "{not json");
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage()]));
    renderChannelAreaForUser();
    const bubble = await screen.findByTestId("chat-msg-bubble");

    fireEvent.mouseEnter(bubble);

    expect(screen.getByRole("button", { name: "Reagir rapidamente com 👍" })).toBeVisible();
  });

  it("toggles a quick reaction directly and opens the full grid only from more", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderChannelAreaForUser();
    const bubble = await screen.findByTestId("chat-msg-bubble");
    fireEvent.mouseEnter(bubble);

    await userEvent.click(screen.getByRole("button", { name: "Reagir rapidamente com 👍" }));
    expect(wsMockState.toggleReaction).toHaveBeenCalledWith("m1", "👍");
    expect(screen.queryByRole("dialog", { name: "Escolher reação" })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Mais reações" }));
    expect(screen.getByRole("dialog", { name: "Escolher reação" })).toBeVisible();
    fireEvent.mouseLeave(bubble);
    expect(screen.getByRole("button", { name: "Mais reações" })).toBeVisible();
  });

  // The badge's emoji is not a value this client picked: it came back on the
  // message the server sent, and the server validates it again on the toggle.
  // The lazy catalog is a picker's index, so whether it happens to be in memory
  // must not decide whether an existing reaction can be joined (issue #496).
  it("allows toggling an existing server reaction before the lazy catalog has loaded", async () => {
    resetEmojiCatalogCache();
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "m1",
          reactions: [{ emoji: "🏳️‍🌈", count: 1, reactedByMe: false, users: [] }],
        }),
      ]),
    );
    renderChannelAreaForUser();

    const badge = await screen.findByRole("button", { name: "Adicionar reação 🏳️‍🌈" });
    // The reproduction depends on this: nothing has loaded the chunk, so the
    // catalog cannot answer for an emoji outside the server's quick row.
    expect(isCatalogedEmoji("🏳️‍🌈")).toBe(false);
    await userEvent.click(badge);

    expect(wsMockState.toggleReaction).toHaveBeenCalledWith("m1", "🏳️‍🌈");
    expect(screen.queryByText("Emoji não permitido para reações.")).toBeNull();
  });

  it("toggles the same existing reaction once the catalog is loaded", async () => {
    resetEmojiCatalogCache();
    await loadEmojiCatalog();
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "m1",
          reactions: [{ emoji: "🏳️‍🌈", count: 2, reactedByMe: true, users: [] }],
        }),
      ]),
    );
    renderChannelAreaForUser();

    await userEvent.click(await screen.findByRole("button", { name: "Remover reação 🏳️‍🌈" }));

    expect(wsMockState.toggleReaction).toHaveBeenCalledWith("m1", "🏳️‍🌈");
    expect(screen.queryByText("Emoji não permitido para reações.")).toBeNull();
  });

  it("toggles a quick reaction before the lazy catalog has loaded", async () => {
    resetEmojiCatalogCache();
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderChannelAreaForUser();
    fireEvent.mouseEnter(await screen.findByTestId("chat-msg-bubble"));

    expect(isCatalogedEmoji("👍")).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Reagir rapidamente com 👍" }));

    expect(wsMockState.toggleReaction).toHaveBeenCalledWith("m1", "👍");
    expect(screen.queryByText("Emoji não permitido para reações.")).toBeNull();
  });

  // A use is what the reader chose *here* and the server confirmed, so the
  // reaction has to start as a local toggle: an event with no intent behind it
  // came from somewhere else and does not shape this client's history (#496).
  it("stores a confirmed own reaction as the most recent allowed emoji", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderChannelAreaForUser();
    const bubble = await screen.findByTestId("chat-msg-bubble");
    fireEvent.mouseEnter(bubble);
    await userEvent.click(screen.getByRole("button", { name: "Reagir rapidamente com 😂" }));

    act(() =>
      wsMockState.capturedReactionUpdated?.({
        type: "reaction.updated",
        target_type: "channel",
        target_id: "geral",
        message_id: "m1",
        reaction: {
          message_id: "m1",
          actor_user_id: "me-123",
          emoji: "😂",
          added: true,
          reactions: [{ emoji: "😂", count: 1 }],
        },
      }),
    );

    await waitFor(() =>
      expect(
        JSON.parse(localStorage.getItem("nchat_emoji_usage:me-123") ?? "null").entries[0].emoji,
      ).toBe("😂"),
    );
  });

  it("renders a confirmed reaction when local preference storage is unavailable", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    renderChannelAreaForUser();
    const bubble = await screen.findByTestId("chat-msg-bubble");
    fireEvent.mouseEnter(bubble);
    await userEvent.click(screen.getByRole("button", { name: "Reagir rapidamente com 👍" }));

    act(() =>
      wsMockState.capturedReactionUpdated?.({
        type: "reaction.updated",
        target_type: "channel",
        target_id: "geral",
        message_id: "m1",
        reaction: {
          message_id: "m1",
          actor_user_id: "me-123",
          emoji: "👍",
          added: true,
          reactions: [{ emoji: "👍", count: 1 }],
        },
      }),
    );

    expect(await screen.findByRole("button", { name: "Remover reação 👍" })).toBeVisible();
    setItem.mockRestore();
  });

  it("renders reaction counts and reacts with an emoji chosen from the full picker", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "m1",
          reactions: [{ emoji: "🎉", count: 3, reactedByMe: true, users: [] }],
        }),
      ]),
    );
    renderChannelArea();

    expect(await screen.findByRole("button", { name: "Remover reação 🎉" })).toHaveTextContent("3");
    await openFullReactionPicker();
    await userEvent.type(await screen.findByRole("searchbox", { name: "Buscar emoji" }), "polegar");
    // 👍 has skin tones, so choosing it asks which one — against the emoji
    // itself, not a control in the header.
    await userEvent.click(await screen.findByRole("button", { name: "polegar para cima" }));
    await userEvent.click(
      await screen.findByRole("button", { name: "polegar para cima — Padrão" }),
    );

    expect(wsMockState.toggleReaction).toHaveBeenCalledWith("m1", "👍");
    expect(screen.queryByRole("dialog", { name: "Escolher reação" })).not.toBeInTheDocument();
    // The picker is served by the bundled catalog: choosing from it costs no
    // request beyond the one configuration call the conversation already made.
    expect(mockFetchAllowedReactionEmojis).toHaveBeenCalledTimes(1);
  });

  it("does not render a persistent add-reaction button when the message has zero reactions", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage()]));
    renderChannelArea();

    await screen.findByTestId("chat-msg-bubble");
    expect(screen.queryByRole("button", { name: "Adicionar reação" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Mais reações" })).not.toBeInTheDocument();
  });

  it("closes the controlled reaction picker on Escape and outside click", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage()]));
    renderChannelArea();

    await openFullReactionPicker();
    expect(screen.getByRole("dialog", { name: "Escolher reação" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Escolher reação" })).not.toBeInTheDocument();

    await openFullReactionPicker();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("dialog", { name: "Escolher reação" })).not.toBeInTheDocument();
  });

  // Escape is a keyboard gesture, so it has to leave the keyboard somewhere
  // usable: the button the reader opened the picker from.
  it("returns focus to the opener when the picker is closed with Escape", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage()]));
    renderChannelArea();

    await openFullReactionPicker();
    await screen.findByRole("searchbox", { name: "Buscar emoji" });
    fireEvent.keyDown(document, { key: "Escape" });

    expect(screen.getByRole("button", { name: "Mais reações" })).toHaveFocus();
  });

  it("returns focus to the opener after an emoji is chosen", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderChannelArea();

    await openFullReactionPicker();
    await userEvent.type(await screen.findByRole("searchbox", { name: "Buscar emoji" }), "foguete");
    await userEvent.click(await screen.findByRole("button", { name: "foguete" }));

    expect(wsMockState.toggleReaction).toHaveBeenCalledWith("m1", "🚀");
    expect(screen.getByRole("button", { name: "Mais reações" })).toHaveFocus();
  });

  it("names who reacted on the badge, and keeps that name current in realtime", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "m1",
          reactions: [
            {
              emoji: "🎉",
              count: 1,
              reactedByMe: false,
              users: [{ userId: "u-2", displayName: "Caio Almeida" }],
            },
          ],
        }),
      ]),
    );
    renderChannelAreaForUser();

    const badge = await screen.findByRole("button", { name: "Adicionar reação 🎉" });
    expect(badge).toHaveAccessibleDescription("🎉: Caio Almeida");

    act(() =>
      wsMockState.capturedReactionUpdated?.({
        type: "reaction.updated",
        target_type: "channel",
        target_id: "geral",
        message_id: "m1",
        reaction: {
          message_id: "m1",
          actor_user_id: "me-123",
          emoji: "🎉",
          added: true,
          reactions: [
            {
              emoji: "🎉",
              count: 2,
              users: [
                { user_id: "u-2", display_name: "Caio Almeida" },
                { user_id: "me-123", display_name: "Álvaro Neto" },
              ],
            },
          ],
        },
      }),
    );

    // No reload, no refetch and no request per hover: the event carried the
    // names, and the reader is named "Você" rather than by their own name.
    const updated = await screen.findByRole("button", { name: "Remover reação 🎉" });
    expect(updated).toHaveAccessibleDescription("🎉: Você e Caio Almeida");
    expect(updated).toHaveTextContent("2");
    expect(mockFetchChannelMessages).toHaveBeenCalledTimes(1);
  });

  it("drops an author from the badge when their reaction is removed in realtime", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "m1",
          reactions: [
            {
              emoji: "🎉",
              count: 2,
              reactedByMe: false,
              users: [
                { userId: "u-2", displayName: "Caio Almeida" },
                { userId: "u-3", displayName: "Bruna Dias" },
              ],
            },
          ],
        }),
      ]),
    );
    renderChannelAreaForUser();
    await screen.findByRole("button", { name: "Adicionar reação 🎉" });

    act(() =>
      wsMockState.capturedReactionUpdated?.({
        type: "reaction.updated",
        target_type: "channel",
        target_id: "geral",
        message_id: "m1",
        reaction: {
          message_id: "m1",
          actor_user_id: "u-3",
          emoji: "🎉",
          added: false,
          reactions: [
            { emoji: "🎉", count: 1, users: [{ user_id: "u-2", display_name: "Caio Almeida" }] },
          ],
        },
      }),
    );

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Adicionar reação 🎉" }),
      ).toHaveAccessibleDescription("🎉: Caio Almeida"),
    );
  });

  it.each([
    ["middle", 400, 426, 243],
    ["viewport footer", 730, 756, 573],
  ])(
    "portals and positions the picker above a message near the %s",
    async (_name, top, bottom, expectedTop) => {
      mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage()]));
      const rectSpy = vi
        .spyOn(Element.prototype, "getBoundingClientRect")
        .mockImplementation(function (this: Element) {
          if (this.getAttribute("aria-label") === "Mais reações") {
            return {
              x: 450,
              y: top,
              left: 450,
              right: 480,
              top,
              bottom,
              width: 30,
              height: bottom - top,
              toJSON: () => ({}),
            };
          }
          if (this.classList.contains("chat-emoji-surface")) {
            return {
              x: 0,
              y: 0,
              left: 0,
              right: 188,
              top: 0,
              bottom: 150,
              width: 188,
              height: 150,
              toJSON: () => ({}),
            };
          }
          return layoutRect.call(this);
        });
      renderChannelArea();

      await openFullReactionPicker();

      const dialog = screen.getByRole("dialog", { name: "Escolher reação" });
      expect(dialog.parentElement).toBe(document.body);
      expect(dialog).toHaveStyle({ left: "292px", top: `${expectedTop}px`, visibility: "visible" });
      rectSpy.mockRestore();
    },
  );

  // A button with no room for the picker above it or below it (issue #839
  // follow-up): the picker is not squeezed across its own button, it closes.
  it("closes the picker when it fits on neither side of its button", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage()]));
    const rectSpy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: Element) {
        if (this.getAttribute("aria-label") === "Mais reações") {
          return domRect({ left: 450, right: 480, top: 100, bottom: 700, width: 30, height: 600 });
        }
        if (this.classList.contains("chat-emoji-surface")) {
          return domRect({ right: 188, bottom: 150, width: 188, height: 150 });
        }
        return layoutRect.call(this);
      });
    renderChannelArea();

    await openFullReactionPicker();

    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Escolher reação" })).not.toBeInTheDocument(),
    );
    rectSpy.mockRestore();
  });

  // The picker opens at the size of its Suspense fallback and grows when the
  // lazily-imported catalog lands. Without a second placement it would keep the
  // position computed for the small box and hang off the viewport.
  it("re-places the picker when its lazily-loaded content changes size", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage()]));
    let pickerHeight = 40;
    const rectSpy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: Element) {
        if (this.getAttribute("aria-label") === "Mais reações") {
          return domRect({ left: 450, right: 480, top: 100, bottom: 130, width: 30, height: 30 });
        }
        if (this.classList.contains("chat-emoji-surface")) {
          return domRect({ right: 188, bottom: pickerHeight, width: 188, height: pickerHeight });
        }
        return layoutRect.call(this);
      });
    renderChannelArea();

    await openFullReactionPicker();
    const dialog = screen.getByRole("dialog", { name: "Escolher reação" });
    // 100 (anchor top) - 40 (fallback height) - 7 (gap): it fits above.
    expect(dialog).toHaveStyle({ top: "53px" });

    pickerHeight = 400;
    act(() => flushResizeObservers());

    // Too tall to fit above now, so it flips below the anchor — and stays whole
    // inside the viewport instead of keeping the stale placement.
    expect(dialog).toHaveStyle({ top: "137px" });
    expect(137 + pickerHeight).toBeLessThanOrEqual(window.innerHeight);
    rectSpy.mockRestore();
  });

  // The finding this covers: removing the last reaction used to make the badge
  // vanish between two frames. It now leaves, and is unmounted by its own
  // animation rather than by a timer.
  it("plays the badge out before removing it, end to end", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "m1",
          reactions: [{ emoji: "🎉", count: 1, reactedByMe: true, users: [] }],
        }),
      ]),
    );
    renderChannelAreaForUser();
    const badge = await screen.findByRole("button", { name: "Remover reação 🎉" });
    const slot = badge.closest(".chat-msg-area__reaction-slot") as HTMLElement;

    act(() =>
      wsMockState.capturedReactionUpdated?.({
        type: "reaction.updated",
        target_type: "channel",
        target_id: "geral",
        message_id: "m1",
        reaction: {
          message_id: "m1",
          actor_user_id: "me-123",
          emoji: "🎉",
          added: false,
          reactions: [],
        },
      }),
    );

    await waitFor(() => expect(slot).toHaveAttribute("data-exiting", "true"));
    expect(screen.queryByRole("button", { name: /reação 🎉/ })).toBeNull();

    fireEvent.animationEnd(slot);

    await waitFor(() => expect(document.querySelector(".chat-msg-area__reaction-slot")).toBeNull());
  });

  it("stops observing the picker once it is closed", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage()]));
    renderChannelArea();
    await screen.findAllByTestId("chat-msg-bubble");
    // Baseline includes MessageList's own #788 tail-lock observer (the
    // timeline content wrapper), which mounts with the message list itself
    // and is unrelated to the picker.
    const baseline = observedElements().length;

    await openFullReactionPicker();
    expect(observedElements()).toHaveLength(baseline + 1);

    fireEvent.keyDown(document, { key: "Escape" });

    expect(screen.queryByRole("dialog", { name: "Escolher reação" })).not.toBeInTheDocument();
    expect(observedElements()).toHaveLength(baseline);
  });

  it("closes the reaction picker when its anchor leaves the viewport", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage()]));
    const rectSpy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: Element) {
        if (this.getAttribute("aria-label") === "Mais reações") {
          return {
            x: 0,
            y: 900,
            left: 0,
            right: 30,
            top: 900,
            bottom: 930,
            width: 30,
            height: 30,
            toJSON: () => ({}),
          };
        }
        return layoutRect.call(this);
      });
    renderChannelArea();

    await openFullReactionPicker();

    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Escolher reação" })).not.toBeInTheDocument(),
    );
    rectSpy.mockRestore();
  });

  it("keeps the portaled reaction picker anchored when the message list scrolls", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage()]));
    // The toolbar holding the picker closes when its bubble leaves the list's
    // band on scroll (issue #839), and jsdom lays nothing out — so the bubble
    // is given a box inside the list, as it would have in a browser.
    const rectSpy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: Element) {
        if (this.classList.contains("chat-msg-area__list")) {
          return domRect({ right: 800, bottom: 600, width: 800, height: 600 });
        }
        if (this.classList.contains("chat-msg-area__msg-bubble")) {
          return domRect({ top: 200, bottom: 240, left: 100, right: 300, width: 200, height: 40 });
        }
        return layoutRect.call(this);
      });
    renderChannelArea();

    await openFullReactionPicker();
    fireEvent.scroll(screen.getByRole("log", { name: "Mensagens" }));

    expect(screen.getByRole("dialog", { name: "Escolher reação" })).toBeInTheDocument();
    rectSpy.mockRestore();
  });

  it("keeps only one message reaction picker open", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "m1" }), makeMessage({ id: "m2" })]),
    );
    renderChannelArea();

    await openFullReactionPicker(0);
    expect(screen.getAllByRole("dialog", { name: "Escolher reação" })).toHaveLength(1);

    fireEvent.keyDown(document, { key: "Escape" });
    await openFullReactionPicker(1);
    expect(screen.getAllByRole("dialog", { name: "Escolher reação" })).toHaveLength(1);
  });

  it("renders the reaction pill after the authoritative WS update", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderChannelAreaForUser();

    const bubble = await screen.findByTestId("chat-msg-bubble");
    fireEvent.mouseEnter(bubble);
    await userEvent.click(screen.getByRole("button", { name: "Reagir rapidamente com 👍" }));
    expect(wsMockState.toggleReaction).toHaveBeenCalledWith("m1", "👍");

    act(() =>
      wsMockState.capturedReactionUpdated?.({
        type: "reaction.updated",
        target_type: "channel",
        target_id: "geral",
        message_id: "m1",
        reaction: {
          message_id: "m1",
          actor_user_id: "me-123",
          emoji: "👍",
          added: true,
          reactions: [{ emoji: "👍", count: 1 }],
        },
      }),
    );

    expect(await screen.findByRole("button", { name: "Remover reação 👍" })).toHaveTextContent("1");
  });

  // Somebody else reacting with the same emoji moves the confirmed count, but it
  // is not this reader's confirmation: their own toggle stays on top of it.
  it("stacks the reader's pending reaction on another reader's confirmed one", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderChannelAreaForUser();

    const bubble = await screen.findByTestId("chat-msg-bubble");
    fireEvent.mouseEnter(bubble);
    await userEvent.click(screen.getByRole("button", { name: "Reagir rapidamente com 👍" }));

    act(() =>
      wsMockState.capturedReactionUpdated?.({
        type: "reaction.updated",
        target_type: "channel",
        target_id: "geral",
        message_id: "m1",
        reaction: {
          message_id: "m1",
          actor_user_id: "other-user",
          emoji: "👍",
          added: true,
          reactions: [
            { emoji: "👍", count: 1, users: [{ user_id: "other-user", display_name: "Bruna" }] },
          ],
        },
      }),
    );

    const badge = await screen.findByRole("button", { name: "Remover reação 👍" });
    expect(badge).toHaveTextContent("2");
    expect(badge).toHaveAccessibleDescription("👍: Você e Bruna");
  });

  // Whether a reaction may exist is the server's decision, and nothing this
  // client draws can pre-empt it: the toggle below is as legitimate as one gets
  // — the server's own quick row — and the server still refuses it. What the
  // reader must not be left with is the reaction they never got: the optimistic
  // badge goes away again and the refusal is read.
  it("rolls the optimistic reaction back when the server refuses the toggle", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderChannelAreaForUser();
    fireEvent.mouseEnter(await screen.findByTestId("chat-msg-bubble"));
    expect(screen.queryByRole("button", { name: /reação 👍/ })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Reagir rapidamente com 👍" }));
    expect(wsMockState.toggleReaction).toHaveBeenCalledWith("m1", "👍");

    // Drawn before any confirmation: that is the whole point of the optimism,
    // and the whole reason a refusal has to undo it.
    const optimistic = await screen.findByRole("button", { name: "Remover reação 👍" });
    expect(optimistic).toHaveAttribute("aria-pressed", "true");
    expect(optimistic).toHaveTextContent("1");

    act(() =>
      wsMockState.capturedReactionError?.({
        type: "error",
        operation: "reaction",
        code: "invalid_emoji",
      }),
    );

    // The reaction only ever existed locally, so back to confirmed state is back
    // to no badge at all — not a badge showing zero.
    await waitFor(() => expect(screen.queryByRole("button", { name: /reação 👍/ })).toBeNull());
    expect(screen.getByRole("alert")).toHaveTextContent("Não foi possível atualizar a reação.");
  });

  it("renders N reactions and toggles an existing pill without opening the grid", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "m1",
          reactions: [
            { emoji: "👍", count: 2, reactedByMe: false, users: [] },
            { emoji: "🎉", count: 4, reactedByMe: true, users: [] },
          ],
        }),
      ]),
    );
    renderChannelArea();

    await userEvent.click(await screen.findByRole("button", { name: "Adicionar reação 👍" }));

    expect(wsMockState.toggleReaction).toHaveBeenCalledWith("m1", "👍");
    expect(screen.getByRole("button", { name: "Remover reação 🎉" })).toHaveTextContent("4");
    expect(screen.queryByRole("dialog", { name: "Escolher reação" })).not.toBeInTheDocument();
  });

  it("throttles repeated clicks on the same reaction for 300ms", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "m1",
          reactions: [{ emoji: "👍", count: 1, reactedByMe: false, users: [] }],
        }),
      ]),
    );
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    renderChannelArea();
    const reaction = await screen.findByRole("button", { name: "Adicionar reação 👍" });

    await userEvent.click(reaction);
    await userEvent.click(reaction);
    now.mockReturnValue(1_301);
    await userEvent.click(reaction);

    expect(wsMockState.toggleReaction).toHaveBeenCalledTimes(2);
    now.mockRestore();
  });

  it("shows visible feedback when the reaction socket is unavailable", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "m1",
          reactions: [{ emoji: "👍", count: 1, reactedByMe: false, users: [] }],
        }),
      ]),
    );
    wsMockState.toggleReaction.mockReturnValueOnce(false);
    renderChannelArea();

    await userEvent.click(await screen.findByRole("button", { name: "Adicionar reação 👍" }));

    expect(screen.getByRole("alert")).toHaveTextContent(/tempo real indisponível/i);
  });

  it("renders messages from API response", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ bodyText: "Olá, mundo!" })]),
    );
    renderChannelArea();

    await waitFor(() => {
      expect(screen.getByText("Olá, mundo!")).toBeInTheDocument();
    });
  });

  it("renders multiple messages", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({ id: "m1", bodyText: "Primeira mensagem" }),
        makeMessage({ id: "m2", bodyText: "Segunda mensagem" }),
      ]),
    );
    renderChannelArea();

    await waitFor(() => {
      expect(screen.getByText("Primeira mensagem")).toBeInTheDocument();
      expect(screen.getByText("Segunda mensagem")).toBeInTheDocument();
    });
  });

  it("shows placeholder for removed messages instead of body text", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "m1", isRemoved: true, bodyText: "" })]),
    );
    renderChannelArea();

    await waitFor(() => {
      expect(screen.getByText(/mensagem removida/i)).toBeInTheDocument();
    });
  });

  it("removed message does not render body text", async () => {
    const secretBody = "CONTEÚDO-SECRETO";
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "m1", isRemoved: true, bodyText: secretBody })]),
    );
    renderChannelArea();

    await waitFor(() => {
      expect(screen.queryByText(secretBody)).not.toBeInTheDocument();
    });
  });
});

// ── RF-12 typing indicator display name ───────────────────────────────────────

describe("ChatMessageArea — RF-12 typing indicator display name", () => {
  it("shows the server-provided display name even when the local heuristic has no name for that user", async () => {
    // Channel conversation, no messages loaded from "user-elias" and no DM
    // roster at all (this is a channel) — the old client-side heuristic
    // (typingNameByUserId) has no way to resolve this user, and would have
    // fallen back to "Alguém".
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "m1", senderId: "me-123", senderDisplayName: "Me" })]),
    );
    renderChannelAreaForUser();
    await screen.findByTestId("chat-msg-bubble");

    act(() =>
      wsMockState.capturedOnTypingUpdated?.({
        type: "typing.updated",
        target_type: "channel",
        target_id: "geral",
        typing: {
          user_id: "user-elias",
          user_display_name: "Elias Rocha",
          is_typing: true,
        },
      }),
    );

    const indicator = await screen.findByTestId("chat-typing-indicator");
    expect(indicator).toHaveTextContent("Elias Rocha está digitando");
    expect(indicator).not.toHaveTextContent("Alguém");
  });

  it("shows an aggregate label for two, then three or more, simultaneous typists", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "m1", senderId: "me-123", senderDisplayName: "Me" })]),
    );
    renderChannelAreaForUser();
    await screen.findByTestId("chat-msg-bubble");

    act(() =>
      wsMockState.capturedOnTypingUpdated?.({
        type: "typing.updated",
        target_type: "channel",
        target_id: "geral",
        typing: { user_id: "user-a", user_display_name: "Ana", is_typing: true },
      }),
    );
    act(() =>
      wsMockState.capturedOnTypingUpdated?.({
        type: "typing.updated",
        target_type: "channel",
        target_id: "geral",
        typing: { user_id: "user-b", user_display_name: "Bruno", is_typing: true },
      }),
    );
    expect(await screen.findByTestId("chat-typing-indicator")).toHaveTextContent(
      "Ana e Bruno estão digitando",
    );

    act(() =>
      wsMockState.capturedOnTypingUpdated?.({
        type: "typing.updated",
        target_type: "channel",
        target_id: "geral",
        typing: { user_id: "user-c", user_display_name: "Carla", is_typing: true },
      }),
    );
    expect(await screen.findByTestId("chat-typing-indicator")).toHaveTextContent(
      "3 pessoas estão digitando",
    );
  });

  it("in a DM, falls back to the roster's display name when the server sends none", async () => {
    mockFetchDMMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "m1", senderId: "me-123", senderDisplayName: "Me" })]),
    );
    render(
      <MemoryRouter initialEntries={["/chat/dm/dm-juliane"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "me-123",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [
                    {
                      id: "dm-juliane",
                      type: "1:1",
                      name: "Juliane",
                      participants: [
                        {
                          id: "user-elias",
                          displayName: "Elias Rocha",
                          initials: "ER",
                          color: "purple",
                          status: "online",
                        },
                      ],
                    },
                  ],
                }}
              />
            }
          >
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByTestId("chat-msg-bubble");

    act(() =>
      wsMockState.capturedOnTypingUpdated?.({
        type: "typing.updated",
        target_type: "dm",
        target_id: "dm-juliane",
        typing: { user_id: "user-elias", is_typing: true },
      }),
    );

    const indicator = await screen.findByTestId("chat-typing-indicator");
    expect(indicator).toHaveTextContent("Elias Rocha está digitando");
  });
});

// ── Message grouping (same sender / same minute) ──────────────────────────────

describe("ChatMessageArea — message grouping", () => {
  // Helper: build an ISO timestamp at a specific "YYYY-MM-DDTHH:MM" minute.
  function isoAt(minute: string, seconds = "00") {
    return `${minute}:${seconds}.000Z`;
  }

  const SENDER_A = "user-alice";
  const SENDER_B = "user-bob";

  it("consecutive messages from the same sender in the same minute — second has no sender label", async () => {
    const sameMinute = "2024-01-15T10:04";
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "m1",
          senderId: SENDER_A,
          senderDisplayName: "Alice",
          bodyText: "Primeira",
          createdAt: isoAt(sameMinute, "10"),
        }),
        makeMessage({
          id: "m2",
          senderId: SENDER_A,
          senderDisplayName: "Alice",
          bodyText: "Segunda",
          createdAt: isoAt(sameMinute, "45"),
        }),
      ]),
    );
    renderChannelArea();

    await waitFor(() => expect(screen.getByText("Primeira")).toBeInTheDocument());

    // Both messages visible
    expect(screen.getByText("Segunda")).toBeInTheDocument();

    // Alice's name appears only ONCE (only the first message shows sender)
    const senderLabels = screen.getAllByTestId("chat-msg-sender");
    expect(senderLabels).toHaveLength(1);
    expect(senderLabels[0]).toHaveTextContent("Alice");
  });

  it("different sender — sender label appears on every message", async () => {
    const sameMinute = "2024-01-15T10:04";
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "m1",
          senderId: SENDER_A,
          senderDisplayName: "Alice",
          bodyText: "Olá",
          createdAt: isoAt(sameMinute, "10"),
        }),
        makeMessage({
          id: "m2",
          senderId: SENDER_B,
          senderDisplayName: "Bob",
          bodyText: "Oi",
          createdAt: isoAt(sameMinute, "45"),
        }),
      ]),
    );
    renderChannelArea();

    await waitFor(() => expect(screen.getByText("Olá")).toBeInTheDocument());

    // Both senders must have their label visible
    const senderLabels = screen.getAllByTestId("chat-msg-sender");
    expect(senderLabels).toHaveLength(2);
    expect(senderLabels[0]).toHaveTextContent("Alice");
    expect(senderLabels[1]).toHaveTextContent("Bob");
  });

  it("same sender but different minute — second message shows sender label", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "m1",
          senderId: SENDER_A,
          senderDisplayName: "Alice",
          bodyText: "Mensagem das 10:04",
          createdAt: isoAt("2024-01-15T10:04", "00"),
        }),
        makeMessage({
          id: "m2",
          senderId: SENDER_A,
          senderDisplayName: "Alice",
          bodyText: "Mensagem das 10:05",
          createdAt: isoAt("2024-01-15T10:05", "00"),
        }),
      ]),
    );
    renderChannelArea();

    await waitFor(() => expect(screen.getByText("Mensagem das 10:04")).toBeInTheDocument());

    // Different minutes → no grouping → two sender labels
    const senderLabels = screen.getAllByTestId("chat-msg-sender");
    expect(senderLabels).toHaveLength(2);
  });

  it("day divider resets grouping — first message after divider shows sender label", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "m1",
          senderId: SENDER_A,
          senderDisplayName: "Alice",
          bodyText: "Ontem",
          createdAt: "2024-01-14T10:04:00.000Z",
        }),
        makeMessage({
          id: "m2",
          senderId: SENDER_A,
          senderDisplayName: "Alice",
          bodyText: "Hoje",
          createdAt: "2024-01-15T10:04:00.000Z",
        }),
      ]),
    );
    renderChannelArea();

    await waitFor(() => expect(screen.getByText("Ontem")).toBeInTheDocument());

    // Day divider breaks grouping — both messages must show sender label
    const senderLabels = screen.getAllByTestId("chat-msg-sender");
    expect(senderLabels).toHaveLength(2);
  });
});

describe("ChatMessageArea — send message", () => {
  it("send button calls postChannelMessage with correct args", async () => {
    const user = userEvent.setup();
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    mockPostChannelMessage.mockResolvedValue(
      makeMessage({ id: "new-1", bodyText: "Nova mensagem" }),
    );
    renderChannelArea("geral");

    const input = await screen.findByTestId("chat-composer-input");
    await fillEditor(input, "Nova mensagem");

    const sendBtn = screen.getByTestId("chat-send-btn");
    await user.click(sendBtn);

    await waitFor(() => {
      expect(mockPostChannelMessage).toHaveBeenCalledTimes(1);
      // Must not include author_id — the mock call args should only be (channelId, bodyText)
      const [channelId, bodyText] = mockPostChannelMessage.mock.calls[0];
      expect(channelId).toBe("geral");
      expect(bodyText).toBe("Nova mensagem");
    });
  });

  it("send DM calls postDMMessage", async () => {
    const user = userEvent.setup();
    mockFetchDMMessages.mockResolvedValue(emptyPage);
    mockPostDMMessage.mockResolvedValue(makeMessage({ id: "new-2", bodyText: "Oi!" }));
    renderDMArea("dm-juliane");

    const input = await screen.findByTestId("chat-composer-input");
    await fillEditor(input, "Oi!");

    const sendBtn = screen.getByTestId("chat-send-btn");
    await user.click(sendBtn);

    await waitFor(() => {
      expect(mockPostDMMessage).toHaveBeenCalledTimes(1);
      const [dmId, bodyText] = mockPostDMMessage.mock.calls[0];
      expect(dmId).toBe("dm-juliane");
      expect(bodyText).toBe("Oi!");
    });
  });

  it("input cleared after successful send", async () => {
    const user = userEvent.setup();
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    mockPostChannelMessage.mockResolvedValue(makeMessage({ bodyText: "Teste" }));
    renderChannelArea();

    const input = await screen.findByTestId("chat-composer-input");
    await fillEditor(input, "Teste");
    await user.click(screen.getByTestId("chat-send-btn"));

    await waitFor(() => {
      expect(input.textContent?.trim()).toBe("");
    });
  });

  it("send button is disabled when input is empty", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    renderChannelArea();

    const sendBtn = await screen.findByTestId("chat-send-btn");
    expect(sendBtn).toBeDisabled();
  });

  it("Enter key sends message via TipTap keyboard shortcut (exercises submitOnEnter extension)", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    mockPostChannelMessage.mockResolvedValue(makeMessage({ bodyText: "Enter send" }));
    renderChannelArea();

    const input = await screen.findByTestId("chat-composer-input");
    await fillEditor(input, "Enter send");

    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

    await waitFor(() => {
      expect(mockPostChannelMessage).toHaveBeenCalledTimes(1);
    });
  });

  it("Shift+Enter creates a hard break instead of sending", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    mockPostChannelMessage.mockResolvedValue(makeMessage({ bodyText: "line one\nline two" }));
    renderChannelArea();

    const input = await screen.findByTestId("chat-composer-input");
    await fillEditor(input, "line one");

    fireEvent.keyDown(input, { key: "Enter", code: "Enter", shiftKey: true });

    await waitFor(() => expect(input.querySelector("br")).not.toBeNull());
    await fillEditor(input, "line two");
    fireEvent.click(screen.getByTestId("chat-send-btn"));

    await waitFor(() => {
      expect(mockPostChannelMessage).toHaveBeenCalledTimes(1);
      expect(mockPostChannelMessage.mock.calls[0]?.[1]).toBe("line one\nline two");
    });
  });

  it("failed send shows error banner and keeps draft", async () => {
    const user = userEvent.setup();
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    mockPostChannelMessage.mockRejectedValue(new Error("Servidor indisponível"));
    renderChannelArea();

    const input = await screen.findByTestId("chat-composer-input");
    await fillEditor(input, "mensagem com erro");
    await user.click(screen.getByTestId("chat-send-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("chat-send-error")).toBeInTheDocument();
    });

    // Content must be preserved so the user can retry or edit.
    expect(input).toHaveTextContent("mensagem com erro");
  });

  it("non-Error rejection shows generic error message", async () => {
    const user = userEvent.setup();
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    // Reject with a non-Error value (e.g. a plain string) to cover the fallback error message.
    mockPostChannelMessage.mockRejectedValue("raw string failure");
    renderChannelArea();

    const input = await screen.findByTestId("chat-composer-input");
    await fillEditor(input, "test");
    await user.click(screen.getByTestId("chat-send-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("chat-send-error")).toBeInTheDocument();
    });
  });

  it("reply action opens the composer quote and cancel keeps the draft", async () => {
    const user = userEvent.setup();
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "m1",
          senderDisplayName: "Ana",
          bodyText: "**texto citado**",
          bodyFormat: "v2",
        }),
      ]),
    );
    renderChannelAreaForUser();

    const bubble = await screen.findByTestId("chat-msg-bubble");
    fireEvent.mouseEnter(bubble);
    await user.click(screen.getByRole("button", { name: "Responder" }));

    const input = screen.getByTestId("chat-composer-input");
    await waitFor(() => expect(input).toHaveFocus());
    expect(screen.getByTestId("chat-composer-quote")).toHaveTextContent("Ana");
    expect(screen.getByTestId("chat-composer-quote")).toHaveTextContent("texto citado");

    await fillEditor(input, "rascunho");
    await user.click(screen.getByRole("button", { name: "Cancelar resposta" }));

    expect(screen.queryByTestId("chat-composer-quote")).not.toBeInTheDocument();
    expect(input).toHaveTextContent("rascunho");
  });

  it("Escape closes the composer quote", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "m1", senderDisplayName: "Ana" })]),
    );
    renderChannelAreaForUser();

    const bubble = await screen.findByTestId("chat-msg-bubble");
    fireEvent.mouseEnter(bubble);
    await userEvent.click(screen.getByRole("button", { name: "Responder" }));

    const input = screen.getByTestId("chat-composer-input");
    fireEvent.keyDown(input, { key: "Escape", code: "Escape" });

    await waitFor(() =>
      expect(screen.queryByTestId("chat-composer-quote")).not.toBeInTheDocument(),
    );
  });

  it("send with active reply includes parent_message_id and renders the returned quote", async () => {
    const user = userEvent.setup();
    const parent = makeMessage({
      id: "m1",
      senderId: "user-parent",
      senderDisplayName: "Ana",
      bodyText: "mensagem original",
      bodyFormat: "v2",
    });
    mockFetchChannelMessages.mockResolvedValue(messagePage([parent]));
    mockPostChannelMessage.mockResolvedValue(
      makeMessage({
        id: "m2",
        senderId: "me-123",
        bodyText: "resposta",
        bodyFormat: "v3",
        quoted: {
          id: "m1",
          authorId: "user-parent",
          bodyText: "mensagem original",
          bodyFormat: "v2",
          isRemoved: false,
          deletedAt: null,
          createdAt: parent.createdAt,
          linkSafetyState: "",
        },
      }),
    );
    renderChannelAreaForUser();

    const bubble = await screen.findByTestId("chat-msg-bubble");
    fireEvent.mouseEnter(bubble);
    await user.click(screen.getByRole("button", { name: "Responder" }));
    await fillEditor(screen.getByTestId("chat-composer-input"), "resposta");
    await user.click(screen.getByTestId("chat-send-btn"));

    await waitFor(() => expect(mockPostChannelMessage).toHaveBeenCalledTimes(1));
    expect(mockPostChannelMessage.mock.calls[0]?.[2]).toMatchObject({ parentMessageId: "m1" });
    await waitFor(() =>
      expect(screen.queryByTestId("chat-composer-quote")).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId("chat-message-quote")).toHaveTextContent("Ana");
    expect(screen.getByTestId("chat-message-quote")).toHaveTextContent("mensagem original");
  });

  it("renders unavailable quoted messages without fetching the original", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "m2",
          quoted: {
            id: "missing-parent",
            authorId: "user-parent",
            bodyText: "",
            bodyFormat: "v2",
            isRemoved: true,
            deletedAt: new Date().toISOString(),
            createdAt: new Date().toISOString(),
            linkSafetyState: "",
          },
        }),
      ]),
    );
    renderChannelAreaForUser();

    const quote = await screen.findByTestId("chat-message-quote");

    expect(quote).toHaveTextContent("Mensagem original indisponível.");
    expect(quote).toHaveAttribute("aria-disabled", "true");
    const scrollIntoViewMock = window.Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    scrollIntoViewMock.mockClear();
    fireEvent.keyDown(quote, { key: "Enter" });
    expect(scrollIntoViewMock).not.toHaveBeenCalled();
    expect(mockFetchChannelMessage).not.toHaveBeenCalled();
  });

  // Issue #1099: an original outside every loaded page. What the quote says
  // about its author is only what the server said: a name, "" for an author
  // that no longer exists, or nothing at all (a pre-#1099 payload) — which is
  // left unattributed rather than called unknown on a cache miss.
  const unloadedQuoteCases = [
    ["a projected name", "Ana Antiga", "Ana Antiga", "Ir para mensagem original de Ana Antiga"],
    [
      "an author that no longer exists",
      "",
      "Usuário desconhecido",
      "Ir para mensagem original de Usuário desconhecido",
    ],
    ["a pre-#1099 payload", undefined, "Mensagem citada", "Ir para mensagem original"],
  ] as const;

  function expectQuoteLabel(quote: HTMLElement, header: string, jumpName: string) {
    expect(quote).toHaveTextContent(header);
    expect(quote).toHaveAccessibleName(jumpName);
    expect(quote).toHaveTextContent("trecho preservado");
    if (header !== "Usuário desconhecido") {
      expect(quote).not.toHaveTextContent("Usuário desconhecido");
    }
  }

  it.each(unloadedQuoteCases)(
    "names an unloaded quote's author over HTTP from %s",
    async (_case, raw, header, jumpName) => {
      mockFetchChannelMessages.mockResolvedValue(
        messagePage([
          makeMessage({
            id: "m2",
            quoted: {
              id: "missing-parent",
              authorId: "user-parent",
              bodyText: "trecho preservado",
              bodyFormat: "v3",
              isRemoved: false,
              deletedAt: null,
              createdAt: new Date().toISOString(),
              linkSafetyState: "",
              authorDisplayName: parseQuoteAuthorDisplayName(raw),
            },
          }),
        ]),
      );
      renderChannelAreaForUser();

      expectQuoteLabel(await screen.findByTestId("chat-message-quote"), header, jumpName);
    },
  );

  it.each(unloadedQuoteCases)(
    "names an unloaded quote's author over realtime from %s",
    async (_case, raw, header, jumpName) => {
      mockFetchChannelMessages.mockResolvedValue(emptyPage);
      renderChannelArea("geral");
      await screen.findByTestId("chat-msg-empty");
      const now = new Date().toISOString();

      act(() => {
        wsMockState.capturedWSMessageCreated?.({
          type: "message.created",
          workspace_id: "ws-1",
          target_type: "channel",
          target_id: "geral",
          message_id: "m-ws",
          event_id: "evt-quote",
          created_at: now,
          payload: {
            id: "m-ws",
            sender_id: "other-1",
            sender_display_name: "Bruno",
            kind: "text",
            body_text: "resposta",
            created_at: now,
            updated_at: now,
            quoted: {
              id: "missing-parent",
              author_id: "user-parent",
              body: "trecho preservado",
              created_at: now,
              ...(raw === undefined ? {} : { author_display_name: raw }),
            },
          } as WSMessagePayload,
        });
      });

      expectQuoteLabel(await screen.findByTestId("chat-message-quote"), header, jumpName);
    },
  );

  // The original is loaded, and the name it was cached with is stale: only a
  // payload without the field may fall back to it.
  const loadedQuoteCases = [
    ["a projected name", "Ana Nova", "Ana Nova"],
    ["an explicitly empty projection", "", "Usuário desconhecido"],
    ["a pre-#1099 payload", undefined, "Nome Antigo"],
  ] as const;
  const cachedOriginal = () =>
    makeMessage({ id: "parent", senderId: "user-parent", senderDisplayName: "Nome Antigo" });

  function expectLoadedQuoteLabel(quote: HTMLElement, header: string) {
    expect(quote).toHaveTextContent(header);
    expect(quote).toHaveAccessibleName(`Ir para mensagem original de ${header}`);
    if (header !== "Nome Antigo") expect(quote).not.toHaveTextContent("Nome Antigo");
  }

  it.each(loadedQuoteCases)(
    "with the original loaded, labels an HTTP quote from %s",
    async (_case, raw, header) => {
      mockFetchChannelMessages.mockResolvedValue(
        messagePage([
          cachedOriginal(),
          makeMessage({
            id: "m2",
            quoted: {
              id: "parent",
              authorId: "user-parent",
              bodyText: "trecho preservado",
              bodyFormat: "v3",
              isRemoved: false,
              deletedAt: null,
              createdAt: new Date().toISOString(),
              linkSafetyState: "",
              authorDisplayName: parseQuoteAuthorDisplayName(raw),
            },
          }),
        ]),
      );
      renderChannelAreaForUser();

      expectLoadedQuoteLabel(await screen.findByTestId("chat-message-quote"), header);
    },
  );

  it.each(loadedQuoteCases)(
    "with the original loaded, labels a realtime quote from %s",
    async (_case, raw, header) => {
      mockFetchChannelMessages.mockResolvedValue(messagePage([cachedOriginal()]));
      renderChannelArea("geral");
      await screen.findByText("Olá, mundo!");
      const now = new Date().toISOString();

      act(() => {
        wsMockState.capturedWSMessageCreated?.({
          type: "message.created",
          workspace_id: "ws-1",
          target_type: "channel",
          target_id: "geral",
          message_id: "m-ws",
          event_id: "evt-quote-loaded",
          created_at: now,
          payload: {
            id: "m-ws",
            sender_id: "other-1",
            sender_display_name: "Bruno",
            kind: "text",
            body_text: "resposta",
            created_at: now,
            updated_at: now,
            quoted: {
              id: "parent",
              author_id: "user-parent",
              body: "trecho preservado",
              created_at: now,
              ...(raw === undefined ? {} : { author_display_name: raw }),
            },
          } as WSMessagePayload,
        });
      });

      expectLoadedQuoteLabel(await screen.findByTestId("chat-message-quote"), header);
    },
  );

  it("clicking a loaded quote scrolls to the original message", async () => {
    const parent = makeMessage({ id: "m1", senderDisplayName: "Ana", bodyText: "original" });
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        parent,
        makeMessage({
          id: "m2",
          bodyText: "resposta",
          quoted: {
            id: "m1",
            authorId: parent.senderId,
            bodyText: parent.bodyText,
            bodyFormat: parent.bodyFormat,
            isRemoved: false,
            deletedAt: null,
            createdAt: parent.createdAt,
            linkSafetyState: "",
          },
        }),
      ]),
    );
    renderChannelAreaForUser();

    const quotes = await screen.findAllByTestId("chat-message-quote");
    const originalMessageElement = document.querySelector('[data-message-id="m1"]');
    expect(originalMessageElement).not.toBeNull();
    const scrollIntoViewMock = window.Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    scrollIntoViewMock.mockClear();

    await userEvent.click(quotes[0]);

    expect(scrollIntoViewMock).toHaveBeenCalledWith({
      behavior: "smooth",
      block: "center",
    });
    expect(scrollIntoViewMock.mock.contexts[0]).toBe(originalMessageElement);
    // #1099: a loaded original is a jump within the pages already on screen —
    // nothing is reloaded or fetched for it.
    expect(mockFetchChannelMessages).toHaveBeenCalledTimes(1);
  });

  it("keyboard jump highlights the original message briefly", async () => {
    const parent = makeMessage({ id: "m1", senderDisplayName: "Ana", bodyText: "original" });
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        parent,
        makeMessage({
          id: "m2",
          bodyText: "resposta",
          quoted: {
            id: "m1",
            authorId: parent.senderId,
            bodyText: parent.bodyText,
            bodyFormat: parent.bodyFormat,
            isRemoved: false,
            deletedAt: null,
            createdAt: parent.createdAt,
            linkSafetyState: "",
          },
        }),
      ]),
    );
    renderChannelAreaForUser();

    const quotes = await screen.findAllByTestId("chat-message-quote");
    const originalMessageElement = document.querySelector('[data-message-id="m1"]');
    expect(originalMessageElement).not.toBeNull();
    const scrollIntoViewMock = window.Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    scrollIntoViewMock.mockClear();
    vi.useFakeTimers();

    fireEvent.keyDown(quotes[0], { key: "Enter" });

    expect(scrollIntoViewMock).toHaveBeenCalledWith({
      behavior: "smooth",
      block: "center",
    });
    expect(originalMessageElement).toHaveClass("chat-msg-area__msg--highlight");

    act(() => vi.advanceTimersByTime(1_200));

    expect(originalMessageElement).not.toHaveClass("chat-msg-area__msg--highlight");
  });
});

describe("ChatMessageArea — RF-09 cross-channel references", () => {
  it("renders only the generic unavailable state", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ bodyText: "destino", reference: { available: false } })]),
    );
    renderChannelAreaForUser();

    const reference = await screen.findByTestId("chat-message-reference");
    expect(reference).toHaveTextContent("citação indisponível");
    expect(reference).toHaveAttribute("aria-disabled", "true");
    expect(reference).not.toHaveAttribute("role");
    expect(reference).not.toHaveAttribute("tabindex");
    expect(reference).not.toHaveAttribute("title");
    expect(reference).not.toHaveAttribute("data-message-id");
  });

  it("renders authorized rich text as safe React text", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          reference: {
            available: true,
            messageId: "source-1",
            targetType: "channel",
            targetId: "private-1",
            targetLabel: "privado",
            authorDisplayName: "Ana",
            bodyText: "<img src=x onerror=alert(1)>",
            bodyFormat: "v3",
            createdAt: new Date().toISOString(),
            linkSafetyState: "",
          },
        }),
      ]),
    );
    renderChannelAreaForUser();

    const reference = await screen.findByTestId("chat-message-reference");
    expect(reference).toHaveTextContent("#privado");
    expect(reference).toHaveTextContent("<img src=x onerror=alert(1)>");
    expect(reference.querySelector("img")).toBeNull();
    expect(reference.querySelector("script")).toBeNull();
    const referenceLink = screen.getByRole("link", { name: "Ir para mensagem citada" });
    expect(referenceLink).not.toHaveAttribute("aria-label", expect.stringContaining("privado"));
    expect(referenceLink).not.toHaveAttribute("aria-label", expect.stringContaining("Ana"));
    referenceLink.focus();
    await userEvent.keyboard(" ");
    await waitFor(() =>
      expect(mockFetchChannelMessages).toHaveBeenCalledWith(
        "private-1",
        undefined,
        expect.any(AbortSignal),
      ),
    );
  });

  it("ignores unrelated keys and follows an authorized reference by click", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          reference: {
            available: true,
            messageId: "source-1",
            targetType: "channel",
            targetId: "private-1",
            targetLabel: "privado",
            authorDisplayName: "Ana",
            bodyText: "origem",
            bodyFormat: "v3",
            createdAt: new Date().toISOString(),
            linkSafetyState: "",
          },
        }),
      ]),
    );
    renderChannelAreaForUser();
    const reference = await screen.findByRole("link", { name: "Ir para mensagem citada" });

    fireEvent.keyDown(reference, { key: "x" });
    expect(mockFetchChannelMessages).not.toHaveBeenCalledWith(
      "private-1",
      undefined,
      expect.any(AbortSignal),
    );
    await userEvent.click(reference);

    await waitFor(() =>
      expect(mockFetchChannelMessages).toHaveBeenCalledWith(
        "private-1",
        undefined,
        expect.any(AbortSignal),
      ),
    );
  });

  it("uses generic visible labels for an authorized DM reference without optional names", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          reference: {
            available: true,
            messageId: "source-dm",
            targetType: "dm",
            targetId: "dm-private",
            targetLabel: "",
            authorDisplayName: "",
            bodyText: "- um\n- dois",
            bodyFormat: "v3",
            createdAt: new Date().toISOString(),
            linkSafetyState: "",
          },
        }),
      ]),
    );
    renderChannelAreaForUser();

    const reference = await screen.findByTestId("chat-message-reference");
    expect(reference).toHaveTextContent("Conversa");
    expect(reference).toHaveTextContent("Usuário");
    expect(reference.querySelector(".chat-msg-area__reference-body ul")).not.toBeNull();
    expect(reference.querySelector("button ul")).toBeNull();
  });

  it.each([
    ["null", null],
    ["primitive", "not-an-object"],
    [
      "empty message ID",
      {
        referencedMessageId: "",
        referenceTargetKind: "channel",
        referenceTargetId: rf09SourceChannelID,
      },
    ],
    [
      "whitespace message ID",
      {
        referencedMessageId: "   ",
        referenceTargetKind: "channel",
        referenceTargetId: rf09SourceChannelID,
      },
    ],
    [
      "malformed message ID",
      {
        referencedMessageId: "../../private-message?leak=true",
        referenceTargetKind: "channel",
        referenceTargetId: rf09SourceChannelID,
      },
    ],
    [
      "oversized message ID",
      {
        referencedMessageId: "a".repeat(10_000),
        referenceTargetKind: "channel",
        referenceTargetId: rf09SourceChannelID,
      },
    ],
    [
      "nil message UUID",
      {
        referencedMessageId: "00000000-0000-0000-0000-000000000000",
        referenceTargetKind: "channel",
        referenceTargetId: rf09SourceChannelID,
      },
    ],
    [
      "empty target ID",
      {
        referencedMessageId: rf09SourceMessageID,
        referenceTargetKind: "channel",
        referenceTargetId: "",
      },
    ],
    [
      "malformed target ID",
      {
        referencedMessageId: rf09SourceMessageID,
        referenceTargetKind: "channel",
        referenceTargetId: "javascript:alert(1)",
      },
    ],
    [
      "unknown target kind",
      {
        referencedMessageId: rf09SourceMessageID,
        referenceTargetKind: "thread",
        referenceTargetId: rf09SourceChannelID,
      },
    ],
    [
      "missing target kind",
      {
        referencedMessageId: rf09SourceMessageID,
        referenceTargetId: rf09SourceChannelID,
      },
    ],
  ])("ignores %s without resolving a reference", async (_name, state) => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    renderPendingReferenceState(state);

    await waitFor(() => expect(mockFetchChannelMessages).toHaveBeenCalled());
    expect(mockFetchChannelMessage).not.toHaveBeenCalled();
    expect(mockFetchDMMessage).not.toHaveBeenCalled();
    expect(screen.queryByTestId("chat-composer-reference")).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("private-message");
    expect(mockPostChannelMessage).not.toHaveBeenCalled();
  });

  it("does not send an invalid pending reference", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    mockPostChannelMessage.mockResolvedValue(makeMessage({ id: "created", bodyText: "seguro" }));
    renderPendingReferenceState({
      referencedMessageId: "not-a-uuid",
      referenceTargetKind: "channel",
      referenceTargetId: rf09SourceChannelID,
    });

    await screen.findByTestId("chat-msg-empty");
    await fillEditor(screen.getByTestId("chat-composer-input"), "seguro");
    await userEvent.click(screen.getByTestId("chat-send-btn"));

    await waitFor(() => expect(mockPostChannelMessage).toHaveBeenCalledTimes(1));
    expect(mockPostChannelMessage.mock.calls[0]?.slice(0, 3)).toEqual([
      "destination",
      "seguro",
      {
        parentMessageId: undefined,
        referencedMessageId: undefined,
        attachmentIds: undefined,
        idempotencyKey: expect.any(String),
        // Issue #824: carried on every send and omitted from the wire when
        // false, which chatApiAcknowledgement.test.ts asserts separately.
        priority: "standard",
        acknowledgementRequired: false,
        persistentNotifications: false,
      },
    ]);
    expect(mockFetchChannelMessage).not.toHaveBeenCalled();
    expect(mockFetchDMMessage).not.toHaveBeenCalled();
  });

  it("loads an authorized preview once without expanding or persisting nested data", async () => {
    let resolveSource!: (message: Message) => void;
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    mockFetchChannelMessage.mockReturnValue(
      new Promise<Message>((resolve) => {
        resolveSource = resolve;
      }),
    );
    renderPendingReference();

    const loading = await screen.findByTestId("chat-composer-reference");
    expect(loading).toHaveTextContent("Carregando citação…");
    expect(screen.getByRole("status")).toHaveTextContent("Carregando citação…");
    expect(mockFetchChannelMessage).toHaveBeenCalledTimes(1);
    expect(mockFetchChannelMessage).toHaveBeenCalledWith(
      rf09SourceChannelID,
      rf09SourceMessageID,
      expect.any(AbortSignal),
    );

    resolveSource(
      makeMessage({
        id: rf09SourceMessageID,
        senderDisplayName: "Autora protegida",
        bodyText: "**conteúdo autorizado**",
        bodyFormat: "v3",
        reference: {
          available: true,
          messageId: "nested-secret-id",
          targetType: "channel",
          targetId: "nested-private-channel",
          targetLabel: "Canal aninhado secreto",
          authorDisplayName: "Autor aninhado",
          bodyText: "segredo aninhado",
          bodyFormat: "v3",
          createdAt: new Date().toISOString(),
          linkSafetyState: "",
        },
      }),
    );

    const preview = await screen.findByTestId("chat-composer-reference");
    expect(preview).toHaveTextContent("Autora protegida · #Origem privada");
    expect(preview).toHaveTextContent("conteúdo autorizado");
    expect(preview.querySelector("strong")).not.toBeNull();
    expect(preview).not.toHaveTextContent("segredo aninhado");
    expect(preview).not.toHaveTextContent("Canal aninhado secreto");
    const persisted = [localStorage, sessionStorage].flatMap((storage) =>
      Array.from({ length: storage.length }, (_, index) =>
        storage.getItem(storage.key(index) ?? ""),
      ),
    );
    expect(persisted.join(" ")).not.toContain("conteúdo autorizado");
    expect(persisted.join(" ")).not.toContain("Autora protegida");
  });

  it.each([403, 404])("fails closed when preview GET returns %i", async (status) => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    mockFetchChannelMessage.mockRejectedValue(Object.assign(new Error("protected"), { status }));
    renderPendingReference();

    const preview = await screen.findByTestId("chat-composer-reference");
    await waitFor(() => expect(preview).toHaveTextContent("citação indisponível"));
    const html = preview.outerHTML;
    expect(html).not.toContain("Origem privada");
    expect(html).not.toContain("protected");
    expect(html).not.toContain(rf09SourceMessageID);
    expect(preview).not.toHaveAttribute("title");
  });

  it("uses the authorized DM single-message GET for a DM origin", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    mockFetchDMMessage.mockResolvedValue(
      makeMessage({
        id: rf09SourceMessageID,
        senderDisplayName: "Bruno",
        bodyText: "origem em DM",
      }),
    );
    renderPendingReference(rf09SourceMessageID, { kind: "dm", id: rf09SourceDMID });

    expect(await screen.findByTestId("chat-composer-reference")).toHaveTextContent(
      "Bruno · Conversa privada",
    );
    expect(mockFetchDMMessage).toHaveBeenCalledWith(
      rf09SourceDMID,
      rf09SourceMessageID,
      expect.any(AbortSignal),
    );
  });

  it("accepts canonical UUIDs with uppercase hexadecimal digits", async () => {
    const messageID = "ABCDEF12-3456-4789-ABCD-EF1234567890";
    const channelID = "ABCDEF12-3456-4789-8BCD-EF1234567891";
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    mockFetchChannelMessage.mockResolvedValue(
      makeMessage({ id: messageID, senderDisplayName: "Ana", bodyText: "origem válida" }),
    );
    renderPendingReference(messageID, { kind: "channel", id: channelID });

    expect(await screen.findByTestId("chat-composer-reference")).toHaveTextContent("origem válida");
    expect(mockFetchChannelMessage).toHaveBeenCalledWith(
      channelID,
      messageID,
      expect.any(AbortSignal),
    );
  });

  it("aborts the preview request on unmount", async () => {
    let signal: AbortSignal | undefined;
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    mockFetchChannelMessage.mockImplementation((_channelId, _messageId, requestSignal) => {
      signal = requestSignal;
      return new Promise<Message>(() => undefined);
    });
    const view = renderPendingReference();

    await waitFor(() => expect(signal).toBeDefined());
    view.unmount();
    expect(signal?.aborted).toBe(true);
  });

  it("cancels an in-flight preview and ignores its late response", async () => {
    let signal: AbortSignal | undefined;
    let resolveSource!: (message: Message) => void;
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    mockFetchChannelMessage.mockImplementation((_channelId, _messageId, requestSignal) => {
      signal = requestSignal;
      return new Promise<Message>((resolve) => {
        resolveSource = resolve;
      });
    });
    renderPendingReference();
    await screen.findByText("Carregando citação…");

    await userEvent.click(screen.getByRole("button", { name: "Cancelar citação" }));
    expect(signal?.aborted).toBe(true);
    resolveSource(makeMessage({ id: rf09SourceMessageID, bodyText: "conteúdo que chegou tarde" }));
    await act(async () => undefined);
    expect(screen.queryByTestId("chat-composer-reference")).not.toBeInTheDocument();
    expect(screen.queryByText("conteúdo que chegou tarde")).not.toBeInTheDocument();
  });

  it("aborts a stale ID request and renders only the latest selection", async () => {
    let firstSignal: AbortSignal | undefined;
    let resolveFirst!: (message: Message) => void;
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    mockFetchChannelMessage.mockImplementation((_channelId, messageId, signal) => {
      if (messageId === rf09SourceMessageID) {
        firstSignal = signal;
        return new Promise<Message>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(
        makeMessage({
          id: rf09SecondMessageID,
          senderDisplayName: "Nova",
          bodyText: "nova origem",
        }),
      );
    });

    function ReferenceSwitcher() {
      const navigate = useNavigate();
      return (
        <>
          <button
            type="button"
            onClick={() =>
              navigate("/chat/channel/destination", {
                state: {
                  referencedMessageId: rf09SecondMessageID,
                  referenceTargetKind: "channel",
                  referenceTargetId: rf09SourceChannelID,
                },
              })
            }
          >
            Trocar origem
          </button>
          <Outlet
            context={{
              currentUserId: "me-123",
              workspaceId: "workspace-1",
              channels: [
                { id: "destination", name: "Destino", type: "public" },
                { id: rf09SourceChannelID, name: "Origem privada", type: "private" },
              ],
              dms: [],
            }}
          />
        </>
      );
    }

    render(
      <MemoryRouter
        initialEntries={[
          {
            pathname: "/chat/channel/destination",
            state: {
              referencedMessageId: rf09SourceMessageID,
              referenceTargetKind: "channel",
              referenceTargetId: rf09SourceChannelID,
            },
          },
        ]}
      >
        <Routes>
          <Route path="/chat" element={<ReferenceSwitcher />}>
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText("Carregando citação…");

    await userEvent.click(screen.getByRole("button", { name: "Trocar origem" }));
    expect(firstSignal?.aborted).toBe(true);
    expect(await screen.findByText("nova origem")).toBeInTheDocument();
    resolveFirst(makeMessage({ id: rf09SourceMessageID, bodyText: "origem obsoleta" }));
    await act(async () => undefined);
    expect(screen.queryByText("origem obsoleta")).not.toBeInTheDocument();
    expect(mockFetchChannelMessage).toHaveBeenCalledTimes(2);
  });

  it("preserves the authorized reference after a failed send", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    mockFetchChannelMessage.mockResolvedValue(
      makeMessage({ id: rf09SourceMessageID, senderDisplayName: "Ana", bodyText: "origem" }),
    );
    mockPostChannelMessage.mockRejectedValue(new Error("send failed"));
    renderPendingReference();
    await screen.findByText("origem");

    await fillEditor(screen.getByTestId("chat-composer-input"), "tentar enviar");
    await userEvent.click(screen.getByTestId("chat-send-btn"));

    await waitFor(() => expect(mockPostChannelMessage).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("chat-composer-reference")).toHaveTextContent("origem");
  });

  it("selects another channel and sends only the referenced message ID", async () => {
    const source = makeMessage({
      id: rf09SourceMessageID,
      senderDisplayName: "Ana",
      bodyText: "**origem autorizada**",
      bodyFormat: "v3",
    });
    mockFetchChannelMessages.mockImplementation(async (id) =>
      id === rf09SourceChannelID ? messagePage([source]) : emptyPage,
    );
    mockFetchChannelMessage.mockResolvedValue(source);
    mockPostChannelMessage.mockResolvedValue(makeMessage({ id: "created", bodyText: "veja" }));
    render(
      <MemoryRouter initialEntries={[`/chat/channel/${rf09SourceChannelID}`]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "me-123",
                  workspaceId: "workspace-1",
                  channels: [
                    {
                      id: rf09SourceChannelID,
                      name: "Origem",
                      type: "public",
                      canWrite: true,
                    },
                    { id: "destination", name: "Destino", type: "public", canWrite: true },
                  ],
                  dms: [],
                }}
              />
            }
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.mouseEnter(await screen.findByTestId("chat-msg-bubble"));
    const referenceAction = screen.getByRole("button", { name: "Citar em outra conversa" });
    await userEvent.click(referenceAction);
    const closeDialog = screen.getByRole("button", { name: "Fechar" });
    const destinationButton = screen.getByRole("button", { name: /Destino/ });
    expect(closeDialog).toHaveFocus();
    destinationButton.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(closeDialog).toHaveFocus();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(destinationButton).toHaveFocus();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(referenceAction).toHaveFocus();

    await userEvent.click(referenceAction);
    await userEvent.click(screen.getByRole("button", { name: /Destino/ }));
    const preview = await screen.findByTestId("chat-composer-reference");
    expect(preview).toHaveTextContent("Ana · #Origem");
    expect(preview).toHaveTextContent("origem autorizada");
    expect(preview.querySelector("strong")).not.toBeNull();
    expect(mockFetchChannelMessage).toHaveBeenCalledTimes(1);
    expect(mockFetchChannelMessage).toHaveBeenCalledWith(
      rf09SourceChannelID,
      rf09SourceMessageID,
      expect.any(AbortSignal),
    );
    await fillEditor(screen.getByTestId("chat-composer-input"), "veja");
    await userEvent.click(screen.getByTestId("chat-send-btn"));

    await waitFor(() => expect(mockPostChannelMessage).toHaveBeenCalledTimes(1));
    expect(mockPostChannelMessage.mock.calls[0]?.slice(0, 3)).toEqual([
      "destination",
      "veja",
      {
        parentMessageId: undefined,
        referencedMessageId: rf09SourceMessageID,
        attachmentIds: undefined,
        idempotencyKey: expect.any(String),
        // Issue #824: carried on every send and omitted from the wire when
        // false, which chatApiAcknowledgement.test.ts asserts separately.
        priority: "standard",
        acknowledgementRequired: false,
        persistentNotifications: false,
      },
    ]);
    await waitFor(() =>
      expect(screen.queryByTestId("chat-composer-reference")).not.toBeInTheDocument(),
    );
  });
});

// ── Stale response guard ──────────────────────────────────────────────────────

describe("ChatMessageArea — stale response guard", () => {
  it("focuses the new composer only after the switched conversation finishes loading", async () => {
    const user = userEvent.setup();
    let resolveChannel2!: (page: MessagePage) => void;
    mockFetchChannelMessages
      .mockResolvedValueOnce(emptyPage)
      .mockReturnValueOnce(new Promise((resolve) => (resolveChannel2 = resolve)));

    function TwoChannelTest() {
      const navigate = useNavigate();
      return (
        <div>
          <button onClick={() => navigate("/chat/channel/canal-2")}>Ir para canal 2</button>
          <Routes>
            <Route path="/chat/channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Routes>
        </div>
      );
    }

    render(
      <MemoryRouter initialEntries={["/chat/channel/canal-1"]}>
        <TwoChannelTest />
      </MemoryRouter>,
    );

    const channel1Input = await screen.findByTestId("chat-composer-input");
    await waitFor(() => expect(channel1Input).toHaveFocus());

    const switchButton = screen.getByRole("button", { name: "Ir para canal 2" });
    await user.click(switchButton);

    const channel2Input = await screen.findByTestId("chat-composer-input");
    expect(channel2Input).not.toBe(channel1Input);
    await waitFor(() => expect(channel2Input).toHaveAttribute("aria-disabled", "true"));
    expect(switchButton).toHaveFocus();

    const focus = vi.spyOn(channel2Input, "focus");
    await act(async () => resolveChannel2(emptyPage));

    await waitFor(() => expect(channel2Input).toHaveFocus());
    expect(focus).toHaveBeenCalledOnce();
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it("allows only the final composer to autofocus during a rapid conversation switch", async () => {
    const user = userEvent.setup();
    let resolveChannel2!: (page: MessagePage) => void;
    let resolveChannel3!: (page: MessagePage) => void;
    mockFetchChannelMessages
      .mockResolvedValueOnce(emptyPage)
      .mockReturnValueOnce(new Promise((resolve) => (resolveChannel2 = resolve)))
      .mockReturnValueOnce(new Promise((resolve) => (resolveChannel3 = resolve)));

    function ThreeChannelTest() {
      const navigate = useNavigate();
      return (
        <div>
          <button onClick={() => navigate("/chat/channel/canal-2")}>Ir para canal 2</button>
          <button onClick={() => navigate("/chat/channel/canal-3")}>Ir para canal 3</button>
          <Routes>
            <Route path="/chat/channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Routes>
        </div>
      );
    }

    render(
      <MemoryRouter initialEntries={["/chat/channel/canal-1"]}>
        <ThreeChannelTest />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByTestId("chat-composer-input")).toHaveFocus());
    await user.click(screen.getByRole("button", { name: "Ir para canal 2" }));
    const channel2Input = await screen.findByTestId("chat-composer-input");
    await waitFor(() => expect(channel2Input).toHaveAttribute("aria-disabled", "true"));
    const channel2Focus = vi.spyOn(channel2Input, "focus");

    const channel3Button = screen.getByRole("button", { name: "Ir para canal 3" });
    await user.click(channel3Button);
    const channel3Input = await screen.findByTestId("chat-composer-input");
    await waitFor(() => expect(channel3Input).toHaveAttribute("aria-disabled", "true"));
    const channel3Focus = vi.spyOn(channel3Input, "focus");

    await act(async () => resolveChannel2(emptyPage));
    expect(channel2Focus).not.toHaveBeenCalled();
    expect(channel3Button).toHaveFocus();

    await act(async () => resolveChannel3(emptyPage));
    await waitFor(() => expect(channel3Input).toHaveFocus());
    expect(channel2Focus).not.toHaveBeenCalled();
    expect(channel3Focus).toHaveBeenCalledOnce();
  });

  it("response for old target does not render when target changes", async () => {
    const user = userEvent.setup();

    let resolveChannel1: (p: MessagePage) => void;
    const channel1Promise = new Promise<MessagePage>((r) => (resolveChannel1 = r));
    const channel2Page = messagePage([makeMessage({ bodyText: "Mensagem do canal 2" })]);

    // First call → hangs; second call → resolves immediately.
    mockFetchChannelMessages
      .mockReturnValueOnce(channel1Promise)
      .mockResolvedValueOnce(channel2Page);

    // Use a nav button to switch channels inside the same Router.
    function TwoChannelTest() {
      const navigate = useNavigate();
      return (
        <div>
          <button onClick={() => navigate("/chat/channel/canal-2")}>Ir para canal 2</button>
          <Routes>
            <Route path="/chat/channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Routes>
        </div>
      );
    }

    render(
      <MemoryRouter initialEntries={["/chat/channel/canal-1"]}>
        <TwoChannelTest />
      </MemoryRouter>,
    );

    // Switch to canal-2 while canal-1 is still loading.
    await user.click(screen.getByRole("button", { name: "Ir para canal 2" }));

    const currentInput = await screen.findByTestId("chat-composer-input");
    await waitFor(() => expect(currentInput).toHaveFocus());

    // Now let canal-1's stale request resolve.
    resolveChannel1!(messagePage([makeMessage({ bodyText: "Mensagem do canal 1" })]));

    // Canal-2 content must appear.
    await waitFor(() => {
      expect(screen.getByText("Mensagem do canal 2")).toBeInTheDocument();
    });

    // Canal-1 stale message must NOT appear.
    expect(screen.queryByText("Mensagem do canal 1")).not.toBeInTheDocument();
  });

  it("stale send error from old target does not appear in new target", async () => {
    const user = userEvent.setup();

    // Canal-1 messages load immediately; canal-2 messages load immediately.
    mockFetchChannelMessages.mockResolvedValue(emptyPage);

    let rejectSendA: (err: Error) => void;
    const sendAPromise = new Promise<never>((_, rej) => (rejectSendA = rej));
    // Prevent Node.js / Vitest from reporting this as unhandled before
    // sendMessage's catch block runs. The no-op .catch marks the promise as
    // handled so the unhandledRejection event never fires.
    sendAPromise.catch(() => undefined);
    mockPostChannelMessage.mockReturnValueOnce(sendAPromise);

    function TwoChannelTest() {
      const navigate = useNavigate();
      return (
        <div>
          <button onClick={() => navigate("/chat/channel/canal-2")}>Ir para canal 2</button>
          <Routes>
            <Route path="/chat/channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Routes>
        </div>
      );
    }

    render(
      <MemoryRouter initialEntries={["/chat/channel/canal-1"]}>
        <TwoChannelTest />
      </MemoryRouter>,
    );

    // Wait for canal-1 to be ready, then type + send (POST hangs).
    const input = await screen.findByTestId("chat-composer-input");
    await fillEditor(input, "mensagem A");
    await user.click(screen.getByTestId("chat-send-btn"));

    // Navigate to canal-2 while POST for canal-1 is still in-flight.
    await user.click(screen.getByRole("button", { name: "Ir para canal 2" }));

    // Fail the stale POST for canal-1 after navigation.
    rejectSendA!(new Error("Erro do canal A"));

    // Allow microtasks to settle.
    await waitFor(() => {
      expect(screen.queryByTestId("chat-send-error")).not.toBeInTheDocument();
    });
  });

  it("successful send from old target does not add message to new target", async () => {
    const user = userEvent.setup();

    mockFetchChannelMessages.mockResolvedValue(emptyPage);

    let resolveSendA: (m: ReturnType<typeof makeMessage>) => void;
    const sendAPromise = new Promise<ReturnType<typeof makeMessage>>((res) => (resolveSendA = res));
    mockPostChannelMessage.mockReturnValueOnce(sendAPromise);

    function TwoChannelTest() {
      const navigate = useNavigate();
      return (
        <div>
          <button onClick={() => navigate("/chat/channel/canal-2")}>Ir para canal 2</button>
          <Routes>
            <Route path="/chat/channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Routes>
        </div>
      );
    }

    render(
      <MemoryRouter initialEntries={["/chat/channel/canal-1"]}>
        <TwoChannelTest />
      </MemoryRouter>,
    );

    const input = await screen.findByTestId("chat-composer-input");
    await fillEditor(input, "mensagem A sucesso");
    await user.click(screen.getByTestId("chat-send-btn"));

    // Navigate to canal-2 while POST for canal-1 is still in-flight.
    await user.click(screen.getByRole("button", { name: "Ir para canal 2" }));

    // Successfully resolve the stale POST for canal-1.
    resolveSendA!(makeMessage({ bodyText: "mensagem A sucesso" }));

    await waitFor(() => {
      // Canal-2 is ready (empty state or loading done) and shows none of canal-1's content.
      const bubbles = screen.queryAllByTestId("chat-msg-bubble");
      expect(bubbles.some((b) => b.textContent?.includes("mensagem A sucesso"))).toBe(false);
    });
  });

  it("stale send success leaves the new target's composer empty and usable", async () => {
    const user = userEvent.setup();

    mockFetchChannelMessages.mockResolvedValue(emptyPage);

    let resolveSendA: (m: ReturnType<typeof makeMessage>) => void;
    const sendAPromise = new Promise<ReturnType<typeof makeMessage>>((res) => (resolveSendA = res));
    mockPostChannelMessage.mockReturnValueOnce(sendAPromise);

    function TwoChannelTest() {
      const navigate = useNavigate();
      return (
        <div>
          <button onClick={() => navigate("/chat/channel/canal-2")}>Ir para canal 2</button>
          <Routes>
            <Route path="/chat/channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Routes>
        </div>
      );
    }

    render(
      <MemoryRouter initialEntries={["/chat/channel/canal-1"]}>
        <TwoChannelTest />
      </MemoryRouter>,
    );

    // Wait for canal-1 to be ready, type message, and send (POST hangs).
    const input = await screen.findByTestId("chat-composer-input");
    await fillEditor(input, "rascunho canal 1");
    await user.click(screen.getByTestId("chat-send-btn"));

    // Navigate to canal-2 while the POST for canal-1 is still in-flight. The
    // composer is keyed by target, so canal-1's draft is destroyed with it.
    await user.click(screen.getByRole("button", { name: "Ir para canal 2" }));
    const currentInput = await screen.findByTestId("chat-composer-input");
    await waitFor(() => expect(currentInput).toHaveFocus());

    // Resolve the stale POST for canal-1 — should return { status: "stale" }.
    await act(async () => {
      resolveSendA!(makeMessage({ bodyText: "rascunho canal 1" }));
    });

    expect(currentInput).toHaveFocus();

    // Canal-1's draft must never surface in canal-2 — neither in the composer
    // nor in the timeline — and the stale completion must not touch either.
    expect(screen.getByTestId("chat-composer-input")).toHaveTextContent("");
    const bubbles = screen.queryAllByTestId("chat-msg-bubble");
    expect(bubbles.some((b) => b.textContent?.includes("rascunho canal 1"))).toBe(false);
    // No error banner in canal-2.
    expect(screen.queryByTestId("chat-send-error")).not.toBeInTheDocument();
    // The fresh composer is not stuck in a sending state: new content can be sent.
    await fillEditor(screen.getByTestId("chat-composer-input"), "rascunho canal 2");
    await waitFor(() => expect(screen.getByTestId("chat-send-btn")).not.toBeDisabled());
  });

  it("stale send failure shows no error and leaves the new target's composer empty", async () => {
    const user = userEvent.setup();

    mockFetchChannelMessages.mockResolvedValue(emptyPage);

    let rejectSendA: (err: Error) => void;
    const sendAPromise = new Promise<never>((_, rej) => (rejectSendA = rej));
    // Prevent Node.js / Vitest from reporting this as unhandled before
    // sendMessage's catch block runs. The no-op .catch marks the promise as
    // handled so the unhandledRejection event never fires.
    sendAPromise.catch(() => undefined);
    mockPostChannelMessage.mockReturnValueOnce(sendAPromise);

    function TwoChannelTest() {
      const navigate = useNavigate();
      return (
        <div>
          <button onClick={() => navigate("/chat/channel/canal-2")}>Ir para canal 2</button>
          <Routes>
            <Route path="/chat/channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Routes>
        </div>
      );
    }

    render(
      <MemoryRouter initialEntries={["/chat/channel/canal-1"]}>
        <TwoChannelTest />
      </MemoryRouter>,
    );

    const input = await screen.findByTestId("chat-composer-input");
    await fillEditor(input, "rascunho canal 1");
    await user.click(screen.getByTestId("chat-send-btn"));

    // Navigate to canal-2 while POST is still in-flight.
    await user.click(screen.getByRole("button", { name: "Ir para canal 2" }));

    // Reject the stale POST for canal-1 — should return { status: "stale" }, no throw.
    await act(async () => {
      rejectSendA!(new Error("Erro do canal A"));
    });

    // Canal-1's draft was destroyed with its composer and must not reappear.
    expect(screen.getByTestId("chat-composer-input")).toHaveTextContent("");
    // No error banner in canal-2.
    expect(screen.queryByTestId("chat-send-error")).not.toBeInTheDocument();
    // The fresh composer is not stuck in a sending state: new content can be sent.
    await fillEditor(screen.getByTestId("chat-composer-input"), "rascunho canal 2");
    await waitFor(() => expect(screen.getByTestId("chat-send-btn")).not.toBeDisabled());
  });
});

// ── Security: no HTML injection ───────────────────────────────────────────────

describe("ChatMessageArea — XSS safety", () => {
  it("message text is not rendered as HTML", async () => {
    const xssBody = '<img src="x" onerror="window.XSS_FIRED=true">';
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ bodyText: xssBody })]));
    renderChannelArea();

    // Wait for messages to load.
    await waitFor(() => {
      expect(screen.getAllByTestId("chat-msg-bubble").length).toBeGreaterThan(0);
    });

    // No <img> element should have been injected into the DOM.
    expect(document.querySelector('img[src="x"]')).toBeNull();

    // The bubble text content should be the raw string, not parsed HTML.
    const bubble = screen.getAllByTestId("chat-msg-bubble")[0];
    expect(bubble.textContent).toContain("<img");
  });
});

// ── Security: no storage writes ───────────────────────────────────────────────

describe("ChatMessageArea — storage safety", () => {
  it("mounting message area writes nothing to localStorage or sessionStorage", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ bodyText: "Seguro" })]));

    setTokens("test-at");
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

    renderChannelArea();

    await waitFor(() => {
      expect(screen.getByText("Seguro")).toBeInTheDocument();
    });

    expect(setItemSpy).not.toHaveBeenCalled();
    setItemSpy.mockRestore();
  });
});

// ── Infinite scroll (load older messages) ─────────────────────────────────────

// capturedIOCallback is scoped to this describe so that it is isolated from
// tests that don't interact with IntersectionObserver.
describe("ChatMessageArea — infinite scroll", () => {
  let capturedIOCallback: IntersectionObserverCallback | null = null;

  beforeEach(() => {
    capturedIOCallback = null;
    // jsdom does not implement IntersectionObserver — provide a class-based stub.
    // Arrow functions cannot be used as constructors with `new`, so a class is required.
    class MockIO {
      constructor(cb: IntersectionObserverCallback) {
        capturedIOCallback = cb;
      }
      observe = vi.fn();
      disconnect = vi.fn();
      unobserve = vi.fn();
    }
    vi.stubGlobal("IntersectionObserver", MockIO);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("pages back to a directly navigated source outside the latest page, then highlights it", async () => {
    // #1088: the target is reached through the ordinary history — the page it
    // belongs to — never spliced in on its own beside a page it is not part of.
    // The sentinel's observer never fires here, so the older page can only have
    // been asked for by the opening resolution's bounded search.
    const focused = makeMessage({ id: "older-message", bodyText: "mensagem antiga" });
    mockFetchChannelMessages.mockImplementation((_id: string, cursor?: string) =>
      Promise.resolve(
        cursor === "cursor-older"
          ? { messages: [focused], nextCursor: "" }
          : {
              messages: [makeMessage({ id: "latest", bodyText: "recente" })],
              nextCursor: "cursor-older",
            },
      ),
    );
    render(
      <MemoryRouter initialEntries={["/chat/channel/source?message=older-message"]}>
        <Routes>
          <Route path="/chat/channel/:id" element={<ChatMessageArea kind="channel" />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText("mensagem antiga")).toBeInTheDocument();
    expect(mockFetchChannelMessages).toHaveBeenCalledWith(
      "source",
      "cursor-older",
      expect.any(AbortSignal),
    );
    expect(mockFetchChannelMessage).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(window.Element.prototype.scrollIntoView).toHaveBeenCalledWith({
        behavior: "smooth",
        block: "center",
      }),
    );
    expect(
      document.querySelector('[data-message-id="older-message"].chat-msg-area__msg--highlight'),
    ).not.toBeNull();
  });
  it("never lets a page searched for in the conversation left behind move the next one", async () => {
    // #1088 item 10: A is still paging back to its deep link when the reader
    // opens B; A's page arriving afterwards must not land, travel or highlight.
    const user = userEvent.setup();
    let resolveOlderA!: (page: MessagePage) => void;
    mockFetchChannelMessages.mockImplementation((id: string, cursor?: string) => {
      if (id === "canal-b") {
        return Promise.resolve(messagePage([makeMessage({ id: "b-1", bodyText: "conversa B" })]));
      }
      if (cursor === "cursor-a") return new Promise<MessagePage>((r) => (resolveOlderA = r));
      return Promise.resolve({
        messages: [makeMessage({ id: "a-latest", bodyText: "recente de A" })],
        nextCursor: "cursor-a",
      });
    });

    function TwoChannels() {
      const navigate = useNavigate();
      return (
        <div>
          <button onClick={() => navigate("/chat/channel/canal-b")}>Ir para B</button>
          <Routes>
            <Route path="/chat/channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Routes>
        </div>
      );
    }
    render(
      <MemoryRouter initialEntries={["/chat/channel/canal-a?message=a-old"]}>
        <TwoChannels />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(mockFetchChannelMessages).toHaveBeenCalledWith(
        "canal-a",
        "cursor-a",
        expect.any(AbortSignal),
      ),
    );

    await user.click(screen.getByRole("button", { name: "Ir para B" }));
    expect(await screen.findByText("conversa B")).toBeInTheDocument();
    await act(async () =>
      resolveOlderA({
        messages: [makeMessage({ id: "a-old", bodyText: "alvo de A" })],
        nextCursor: "",
      }),
    );

    expect(screen.queryByText("alvo de A")).not.toBeInTheDocument();
    expect(document.querySelector(".chat-msg-area__msg--highlight")).toBeNull();
    expect(window.Element.prototype.scrollIntoView).not.toHaveBeenCalledWith({
      behavior: "smooth",
      block: "center",
    });
  });

  /**
   * #1088: a conversation whose page n holds one message and points at page
   * n+1, up to `last`. `holds(n)` names the message on page n.
   */
  function chainPages(last: number, holds: (n: number) => string) {
    mockFetchChannelMessages.mockImplementation((_id: string, cursor?: string) => {
      const n = cursor ? Number(cursor.slice(1)) : 0;
      return Promise.resolve({
        messages: [makeMessage({ id: holds(n), bodyText: `pagina ${n}` })],
        nextCursor: n === last ? "" : `p${n + 1}`,
      });
    });
  }

  /** Opens the deep link, with a control that asks for the same message again. */
  function openDeepLink(messageId: string) {
    function AskAgain() {
      const navigate = useNavigate();
      return (
        <button
          onClick={() =>
            navigate(`/chat/channel/source?message=${messageId}`, {
              state: withMessageJump(undefined),
            })
          }
        >
          Ir para a mensagem
        </button>
      );
    }
    render(
      <MemoryRouter initialEntries={[`/chat/channel/source?message=${messageId}`]}>
        <AskAgain />
        <Routes>
          <Route path="/chat/channel/:id" element={<ChatMessageArea kind="channel" />} />
        </Routes>
      </MemoryRouter>,
    );
  }

  /** Waits for pages from..to to arrive in order, one round each. */
  async function pagesArrive(from: number, to: number) {
    for (let n = from; n <= to; n += 1) {
      expect(await screen.findByText(`pagina ${n}`)).toBeInTheDocument();
    }
  }

  const travelled = () =>
    vi
      .mocked(window.Element.prototype.scrollIntoView)
      .mock.calls.filter(([options]) => (options as ScrollIntoViewOptions)?.block === "center");

  it("reaches a target found exactly on the last page the cap allows", async () => {
    // Before the fix, asking for that page spent the cap at once and the
    // opening fell back to the tail while the page was still on its way.
    chainPages(12, (n) => (n === 10 ? "target" : `h-${n}`));
    openDeepLink("target");

    await pagesArrive(0, 10);

    await waitFor(() =>
      expect(
        document.querySelector('[data-message-id="target"].chat-msg-area__msg--highlight'),
      ).not.toBeNull(),
    );
    expect(mockFetchChannelMessages).toHaveBeenCalledTimes(11);
  });

  it("keeps paging after a page that only repeated loaded messages", async () => {
    // Page 1 repeats page 0's message: the array is unchanged, the cursor moved.
    chainPages(3, (n) => (n === 1 ? "h-0" : n === 2 ? "target" : `h-${n}`));
    openDeepLink("target");

    expect(await screen.findByText("pagina 2")).toBeInTheDocument();
    expect(mockFetchChannelMessages).toHaveBeenCalledWith("source", "p2", expect.any(AbortSignal));
    await waitFor(() => expect(travelled()).toHaveLength(1));
  });

  it("follows no deep link once the bounded search has given up on it, until asked again", async () => {
    // The target sits past the cap. Once the search settles elsewhere, the
    // reader paging back by hand to the target must not be yanked to it — but
    // asking for it again travels, once (#896).
    chainPages(12, (n) => (n === 12 ? "target" : `h-${n}`));
    openDeepLink("target");

    // The initial page plus exactly MAX_BOUNDARY_SEARCH_PAGES, then it stops.
    await pagesArrive(0, 10);
    expect(mockFetchChannelMessages).toHaveBeenCalledTimes(11);

    for (const n of [11, 12]) {
      act(() => {
        capturedIOCallback?.(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      });
      expect(await screen.findByText(`pagina ${n}`)).toBeInTheDocument();
    }
    expect(document.querySelector(".chat-msg-area__msg--highlight")).toBeNull();
    expect(travelled()).toHaveLength(0);

    await userEvent.setup().click(screen.getByRole("button", { name: "Ir para a mensagem" }));

    await waitFor(() => expect(travelled()).toHaveLength(1));
    expect(
      document.querySelector('[data-message-id="target"].chat-msg-area__msg--highlight'),
    ).not.toBeNull();
    // Neither asked for again nor reloaded: the same conversation, the same pages.
    expect(mockFetchChannelMessages).toHaveBeenCalledTimes(13);
  });

  // ── Issue #1099: a quote whose original no loaded page holds ──────────────

  const quoteOf = (id: string): NonNullable<Message["quoted"]> => ({
    id,
    authorId: "user-old",
    authorDisplayName: "Ana Antiga",
    bodyText: "Salve",
    bodyFormat: "v2",
    isRemoved: false,
    deletedAt: null,
    createdAt: "2026-01-01T10:00:00Z",
    linkSafetyState: "",
  });

  /**
   * A channel whose newest page holds one reply quoting "original", which sits
   * `at` pages back; every other page holds one filler. Older pages fail while
   * `failing()` says so.
   */
  function quotePages(at: number, failing = () => false) {
    mockFetchChannelMessages.mockImplementation((id: string, cursor?: string) => {
      if (id === "canal-b") {
        return Promise.resolve(messagePage([makeMessage({ id: "b-1", bodyText: "conversa B" })]));
      }
      const n = cursor ? Number(cursor.slice(1)) : 0;
      if (n > 0 && failing()) return Promise.reject(new Error("offline"));
      const only =
        n === 0
          ? makeMessage({ id: "reply", bodyText: "resposta recente", quoted: quoteOf("original") })
          : makeMessage({ id: n === at ? "original" : `h-${n}`, bodyText: `pagina ${n}` });
      return Promise.resolve({ messages: [only], nextCursor: n === 12 ? "" : `p${n + 1}` });
    });
  }

  /** The conversation, a probe of the URL, a way to leave for another one, and a pin. */
  function openQuotingConversation() {
    function Controls() {
      const navigate = useNavigate();
      const location = useLocation();
      return (
        <div>
          <output data-testid="location-search">{location.search}</output>
          <button onClick={() => navigate("/chat/channel/canal-b")}>Ir para B</button>
          <button onClick={() => navigate(-1)}>Voltar</button>
          {/* A pin's way in: a marked request that never arms a focus return. */}
          <button onClick={() => navigate("?message=near", { state: withMessageJump(undefined) })}>
            Fixada
          </button>
        </div>
      );
    }
    return render(
      <MemoryRouter initialEntries={["/chat/channel/source"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{ currentUserId: "me-123", workspaceId: "workspace-1", channels: [], dms: [] }}
              />
            }
          >
            <Route
              path="channel/:id"
              element={
                <>
                  <Controls />
                  <ChatMessageArea kind="channel" />
                </>
              }
            />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
  }

  const findQuote = () =>
    screen.findByRole("button", { name: "Ir para mensagem original de Ana Antiga" });
  const originalHighlighted = () =>
    document.querySelector('[data-message-id="original"].chat-msg-area__msg--highlight');
  /**
   * Puts focus on the quote the way a reader gets there: after the opened
   * conversation has handed its initial focus to the composer. Focusing it any
   * earlier races that hand-off, which lands whenever the editor is ready.
   */
  const focusQuoteOnceOpened = async () => {
    await waitFor(() => expect(screen.getByTestId("chat-composer-input")).toHaveFocus());
    const quote = await findQuote();
    quote.focus();
    return quote;
  };
  /** Document-level focusin listeners added during the test and not removed since. */
  function watchFocusInListeners() {
    const live = new Set<EventListenerOrEventListenerObject>();
    const add = vi.spyOn(document, "addEventListener");
    const remove = vi.spyOn(document, "removeEventListener");
    onTestFinished(() => {
      add.mockRestore();
      remove.mockRestore();
    });
    return () => {
      for (const [type, listener] of add.mock.calls) if (type === "focusin") live.add(listener);
      for (const [type, listener] of remove.mock.calls)
        if (type === "focusin") live.delete(listener);
      return live.size;
    };
  }
  /** Loads from the newest page: the opening, and each reload a target owes. */
  const newestPageLoads = () =>
    mockFetchChannelMessages.mock.calls.filter(([, cursor]) => !cursor).length;

  it("names the author of a quote whose original no loaded page holds, and offers the jump", async () => {
    quotePages(3);
    openQuotingConversation();

    const quote = await findQuote();
    expect(quote).toHaveTextContent("Ana Antiga");
    expect(quote).not.toHaveTextContent("Usuário desconhecido");
    expect(quote).toHaveAttribute("tabindex", "0");
    expect(quote).not.toHaveAttribute("aria-disabled");
    // Named before anything was fetched for it: the name is the server's.
    expect(mockFetchChannelMessages).toHaveBeenCalledTimes(1);
  });

  it("pages back to a quoted original on click and highlights exactly it", async () => {
    quotePages(3);
    openQuotingConversation();

    await userEvent.setup().click(await findQuote());

    expect(await screen.findByText("pagina 3")).toBeInTheDocument();
    await waitFor(() => expect(originalHighlighted()).not.toBeNull());
    expect(document.querySelectorAll(".chat-msg-area__msg--highlight")).toHaveLength(1);
    expect(screen.getByTestId("location-search")).toHaveTextContent("?message=original");
    // Bounded by the destination: no page past the one that held it.
    expect(mockFetchChannelMessages).not.toHaveBeenCalledWith(
      "source",
      "p4",
      expect.any(AbortSignal),
    );
    expect(screen.queryByTestId("message-target-missed")).not.toBeInTheDocument();
  });

  it.each([["Enter"], [" "]])("follows the quote from the keyboard with %j", async (key) => {
    quotePages(2);
    openQuotingConversation();

    fireEvent.keyDown(await findQuote(), { key });

    await waitFor(() => expect(originalHighlighted()).not.toBeNull());
  });

  it("brings keyboard focus to the original once the reopened list reaches it", async () => {
    quotePages(2);
    openQuotingConversation();
    const quote = await focusQuoteOnceOpened();
    const liveFocusInListeners = watchFocusInListeners();

    fireEvent.keyDown(quote, { key: "Enter" });

    await waitFor(() => expect(originalHighlighted()).not.toBeNull());
    await waitFor(() =>
      expect(document.querySelector('[data-message-id="original"]')).toHaveFocus(),
    );
    // The return watched the reader's focus only while it was pending.
    expect(liveFocusInListeners()).toBe(0);
  });

  it("leaves focus where the reader moved it while the history was paging in", async () => {
    quotePages(2);
    openQuotingConversation();
    const quote = await focusQuoteOnceOpened();

    fireEvent.keyDown(quote, { key: "Enter" });
    const input = await screen.findByTestId("chat-composer-input");
    input.focus();

    await waitFor(() => expect(originalHighlighted()).not.toBeNull());
    expect(input).toHaveFocus();
  });

  it("leaves focus on another message the reader chose while the original was paging in", async () => {
    let resolveOlder!: (page: MessagePage) => void;
    mockFetchChannelMessages.mockImplementation((_id: string, cursor?: string) => {
      if (cursor) return new Promise<MessagePage>((r) => (resolveOlder = r));
      return Promise.resolve({
        messages: [
          makeMessage({ id: "near", bodyText: "logo acima" }),
          makeMessage({ id: "reply", bodyText: "resposta recente", quoted: quoteOf("original") }),
        ],
        nextCursor: "p1",
      });
    });
    openQuotingConversation();
    const quote = await focusQuoteOnceOpened();
    const liveFocusInListeners = watchFocusInListeners();

    fireEvent.keyDown(quote, { key: "Enter" });
    await waitFor(() =>
      expect(mockFetchChannelMessages).toHaveBeenCalledWith(
        "source",
        "p1",
        expect.any(AbortSignal),
      ),
    );
    // Pending: the return is watching for the reader's own focus.
    expect(liveFocusInListeners()).toBe(1);
    // The reopened list is up; the reader moves to another message of it.
    const near = await waitFor(() => {
      const row = document.querySelector<HTMLElement>('[data-message-id="near"]');
      expect(row).not.toBeNull();
      return row!;
    });
    near.focus();
    // Cancelled by that choice, and no longer watching.
    expect(liveFocusInListeners()).toBe(0);

    await act(async () =>
      resolveOlder({
        messages: [makeMessage({ id: "original", bodyText: "pagina 1" })],
        nextCursor: "",
      }),
    );

    await waitFor(() => expect(originalHighlighted()).not.toBeNull());
    expect(near).toHaveFocus();
  });

  it("drops the focus return when another target replaces the quote's trip", async () => {
    let resolveOlder!: (page: MessagePage) => void;
    mockFetchChannelMessages.mockImplementation((_id: string, cursor?: string) => {
      if (cursor) return new Promise<MessagePage>((r) => (resolveOlder = r));
      return Promise.resolve({
        messages: [
          makeMessage({ id: "near", bodyText: "logo acima" }),
          makeMessage({ id: "reply", bodyText: "resposta recente", quoted: quoteOf("original") }),
        ],
        nextCursor: "p1",
      });
    });
    openQuotingConversation();
    const quote = await focusQuoteOnceOpened();
    const liveFocusInListeners = watchFocusInListeners();

    fireEvent.keyDown(quote, { key: "Enter" });
    await waitFor(() =>
      expect(mockFetchChannelMessages).toHaveBeenCalledWith(
        "source",
        "p1",
        expect.any(AbortSignal),
      ),
    );
    expect(liveFocusInListeners()).toBe(1);
    // A pin, followed without moving focus: the quote's trip is replaced.
    fireEvent.click(screen.getByRole("button", { name: "Fixada" }));
    await waitFor(() =>
      expect(screen.getByTestId("location-search")).toHaveTextContent("?message=near"),
    );
    await waitFor(() => expect(liveFocusInListeners()).toBe(0));

    await act(async () =>
      resolveOlder({
        messages: [makeMessage({ id: "original", bodyText: "pagina 1" })],
        nextCursor: "",
      }),
    );

    expect(await screen.findByText("pagina 1")).toBeInTheDocument();
    expect(document.querySelector('[data-message-id="original"]')).not.toHaveFocus();
  });

  describe("when the reader goes back while the original is paging in", () => {
    /** The opening answers at once; every older page waits for the returned release. */
    function pendingHistory() {
      const pending: Array<(page: MessagePage) => void> = [];
      mockFetchChannelMessages.mockImplementation((_id: string, cursor?: string) => {
        if (cursor) return new Promise<MessagePage>((r) => pending.push(r));
        return Promise.resolve({
          messages: [
            makeMessage({ id: "reply", bodyText: "resposta recente", quoted: quoteOf("original") }),
          ],
          nextCursor: "p1",
        });
      });
      return () =>
        act(async () =>
          pending.splice(0).forEach((resolve) =>
            resolve({
              messages: [makeMessage({ id: "original", bodyText: "pagina 1" })],
              nextCursor: "",
            }),
          ),
        );
    }
    const olderPagesAsked = (times: number) =>
      waitFor(() =>
        expect(mockFetchChannelMessages.mock.calls.filter(([, cursor]) => cursor)).toHaveLength(
          times,
        ),
      );
    const backAtOrigin = async () => {
      fireEvent.click(screen.getByRole("button", { name: "Voltar" }));
      await waitFor(() => expect(screen.getByTestId("location-search")).toBeEmptyDOMElement());
    };

    it("cancels the focus return on the way back, and no late answer revives it", async () => {
      const resolveOlder = pendingHistory();
      openQuotingConversation();
      const quote = await focusQuoteOnceOpened();
      const liveFocusInListeners = watchFocusInListeners();

      fireEvent.keyDown(quote, { key: "Enter" });
      await olderPagesAsked(1);
      expect(liveFocusInListeners()).toBe(1);

      await backAtOrigin();

      // Cancelled at once, before anything else settles.
      expect(liveFocusInListeners()).toBe(0);
      await findQuote();
      await resolveOlder();
      expect(document.querySelector('[data-message-id="original"]')).not.toHaveFocus();
      expect(liveFocusInListeners()).toBe(0);
      expect(screen.getByTestId("location-search")).toBeEmptyDOMElement();
    });

    it("follows a new request after the cancelled one, and lands its focus", async () => {
      const resolveOlder = pendingHistory();
      openQuotingConversation();
      fireEvent.keyDown(await focusQuoteOnceOpened(), { key: "Enter" });
      await olderPagesAsked(1);
      await backAtOrigin();
      const liveFocusInListeners = watchFocusInListeners();

      const again = await findQuote();
      again.focus();
      fireEvent.keyDown(again, { key: "Enter" });
      await olderPagesAsked(2);
      expect(liveFocusInListeners()).toBe(1);
      await resolveOlder();

      await waitFor(() =>
        expect(document.querySelector('[data-message-id="original"]')).toHaveFocus(),
      );
      expect(liveFocusInListeners()).toBe(0);
    });

    it("cancels the focus return the failed reopening had handed to the retry", async () => {
      let newest = 0;
      mockFetchChannelMessages.mockImplementation(() => {
        if (newest++ === 1) return Promise.reject(new Error("offline"));
        return Promise.resolve({
          messages: [
            makeMessage({ id: "reply", bodyText: "resposta recente", quoted: quoteOf("original") }),
          ],
          nextCursor: "",
        });
      });
      openQuotingConversation();
      const quote = await focusQuoteOnceOpened();
      const liveFocusInListeners = watchFocusInListeners();

      fireEvent.keyDown(quote, { key: "Enter" });
      const retry = await screen.findByRole("button", { name: "Tentar novamente" });
      await waitFor(() => expect(retry).toHaveFocus());
      expect(liveFocusInListeners()).toBe(1);

      await backAtOrigin();

      expect(liveFocusInListeners()).toBe(0);
      expect(await findQuote()).toBeInTheDocument();
    });
  });

  it("stops watching the reader's focus when the conversation unmounts mid-trip", async () => {
    mockFetchChannelMessages.mockImplementation((_id: string, cursor?: string) => {
      if (cursor) return new Promise<MessagePage>(() => {});
      return Promise.resolve({
        messages: [
          makeMessage({ id: "reply", bodyText: "resposta recente", quoted: quoteOf("original") }),
        ],
        nextCursor: "p1",
      });
    });
    const { unmount } = openQuotingConversation();
    const quote = await focusQuoteOnceOpened();
    const liveFocusInListeners = watchFocusInListeners();

    fireEvent.keyDown(quote, { key: "Enter" });
    await waitFor(() => expect(liveFocusInListeners()).toBe(1));
    unmount();

    expect(liveFocusInListeners()).toBe(0);
  });

  describe("when the reopening a quote needs fails", () => {
    /** The opening answers; the reopening toward "original" fails until `failing()` stops. */
    function failingReopen(failing: () => boolean) {
      let newest = 0;
      mockFetchChannelMessages.mockImplementation((_id: string, cursor?: string) => {
        if (!cursor && newest++ > 0 && failing()) return Promise.reject(new Error("offline"));
        const n = cursor ? Number(cursor.slice(1)) : 0;
        const only =
          n === 0
            ? makeMessage({
                id: "reply",
                bodyText: "resposta recente",
                quoted: quoteOf("original"),
              })
            : makeMessage({ id: "original", bodyText: "pagina 1" });
        return Promise.resolve({ messages: [only], nextCursor: n === 0 ? "p1" : "" });
      });
    }

    it("hands focus to the retry, and a retry from the keyboard still reaches the original", async () => {
      const user = userEvent.setup();
      let offline = true;
      failingReopen(() => offline);
      openQuotingConversation();
      const quote = await focusQuoteOnceOpened();

      fireEvent.keyDown(quote, { key: "Enter" });

      const retry = await screen.findByRole("button", { name: "Tentar novamente" });
      await waitFor(() => expect(retry).toHaveFocus());

      offline = false;
      await user.keyboard("{Enter}");

      await waitFor(() => expect(originalHighlighted()).not.toBeNull());
      await waitFor(() =>
        expect(document.querySelector('[data-message-id="original"]')).toHaveFocus(),
      );
    });

    it("does not hand the retry focus for a trip another target replaced", async () => {
      let newest = 0;
      const rejections: Array<(error: Error) => void> = [];
      mockFetchChannelMessages.mockImplementation(() => {
        if (newest++ > 0) {
          return new Promise<MessagePage>((_r, reject) => rejections.push(reject));
        }
        return Promise.resolve({
          messages: [
            makeMessage({ id: "reply", bodyText: "resposta recente", quoted: quoteOf("original") }),
          ],
          nextCursor: "p1",
        });
      });
      openQuotingConversation();
      const quote = await focusQuoteOnceOpened();
      const liveFocusInListeners = watchFocusInListeners();

      fireEvent.keyDown(quote, { key: "Enter" });
      await waitFor(() => expect(newest).toBe(2));
      fireEvent.click(screen.getByRole("button", { name: "Fixada" }));
      await waitFor(() =>
        expect(screen.getByTestId("location-search")).toHaveTextContent("?message=near"),
      );
      await act(async () => rejections.forEach((reject) => reject(new Error("offline"))));

      expect(await screen.findByRole("button", { name: "Tentar novamente" })).not.toHaveFocus();
      expect(liveFocusInListeners()).toBe(0);
    });

    it("leaves focus where the reader put it while the reopening was failing", async () => {
      let rejectReopen!: (error: Error) => void;
      let newest = 0;
      mockFetchChannelMessages.mockImplementation(() => {
        if (newest++ > 0) return new Promise<MessagePage>((_r, reject) => (rejectReopen = reject));
        return Promise.resolve({
          messages: [
            makeMessage({ id: "reply", bodyText: "resposta recente", quoted: quoteOf("original") }),
          ],
          nextCursor: "p1",
        });
      });
      openQuotingConversation();
      const quote = await focusQuoteOnceOpened();

      fireEvent.keyDown(quote, { key: "Enter" });
      await waitFor(() => expect(newest).toBe(2));
      const elsewhere = screen.getByRole("button", { name: "Ir para B" });
      elsewhere.focus();
      await act(async () => rejectReopen(new Error("offline")));

      expect(await screen.findByRole("button", { name: "Tentar novamente" })).not.toHaveFocus();
      expect(elsewhere).toHaveFocus();
    });
  });

  it("says when the original cannot be reached, and searches again when asked again", async () => {
    let offline = true;
    quotePages(2, () => offline);
    openQuotingConversation();

    await userEvent.setup().click(await findQuote());

    // Every older page failed; the bounded search ends instead of looping.
    expect(
      await screen.findByText("Não foi possível localizar a mensagem no histórico."),
    ).toBeInTheDocument();
    expect(originalHighlighted()).toBeNull();
    // The opening, the reload toward the target, and at most the capped pages.
    expect(mockFetchChannelMessages.mock.calls.length).toBeLessThanOrEqual(2 + 10);

    // The same quote again is a new, explicit request: it searches again.
    offline = false;
    await userEvent.setup().click(await findQuote());

    await waitFor(() => expect(originalHighlighted()).not.toBeNull());
    expect(newestPageLoads()).toBe(3);
    expect(screen.queryByTestId("message-target-missed")).not.toBeInTheDocument();
  });

  it("keeps the reply and the draft being composed while it pages back", async () => {
    const user = userEvent.setup();
    quotePages(3);
    openQuotingConversation();

    fireEvent.mouseEnter(await screen.findByTestId("chat-msg-bubble"));
    await user.click(screen.getByRole("button", { name: "Responder" }));
    const input = screen.getByTestId("chat-composer-input");
    await fillEditor(input, "rascunho");

    await user.click(await findQuote());
    await waitFor(() => expect(originalHighlighted()).not.toBeNull());

    expect(screen.getByTestId("chat-composer-quote")).toHaveTextContent("resposta recente");
    expect(screen.getByTestId("chat-composer-input")).toHaveTextContent("rascunho");
  });

  it("drops a page searched for a quote once the reader has left the conversation", async () => {
    const user = userEvent.setup();
    let resolveFirst!: (page: MessagePage) => void;
    quotePages(1);
    const paged = mockFetchChannelMessages.getMockImplementation()!;
    mockFetchChannelMessages.mockImplementation((id: string, cursor?: string) =>
      cursor === "p1" ? new Promise<MessagePage>((r) => (resolveFirst = r)) : paged(id, cursor),
    );
    openQuotingConversation();

    await user.click(await findQuote());
    await waitFor(() =>
      expect(mockFetchChannelMessages).toHaveBeenCalledWith(
        "source",
        "p1",
        expect.any(AbortSignal),
      ),
    );
    await user.click(screen.getByRole("button", { name: "Ir para B" }));
    expect(await screen.findByText("conversa B")).toBeInTheDocument();

    await act(async () =>
      resolveFirst({
        messages: [makeMessage({ id: "original", bodyText: "pagina 1" })],
        nextCursor: "",
      }),
    );

    expect(screen.queryByText("pagina 1")).not.toBeInTheDocument();
    expect(document.querySelector(".chat-msg-area__msg--highlight")).toBeNull();
    expect(screen.queryByTestId("message-target-missed")).not.toBeInTheDocument();
  });

  it("lets a later quote replace one still being searched for, whatever answers late", async () => {
    const user = userEvent.setup();
    let resolveOlder!: (page: MessagePage) => void;
    mockFetchChannelMessages.mockImplementation((_id: string, cursor?: string) => {
      if (cursor) return new Promise<MessagePage>((r) => (resolveOlder = r));
      return Promise.resolve({
        messages: [
          makeMessage({ id: "near", bodyText: "logo acima" }),
          makeMessage({
            id: "reply-b",
            bodyText: "sobre o recente",
            quoted: { ...quoteOf("near"), authorDisplayName: "Bruno" },
          }),
          makeMessage({ id: "reply", bodyText: "resposta recente", quoted: quoteOf("original") }),
        ],
        nextCursor: "p1",
      });
    });
    openQuotingConversation();
    const nearHighlighted = () =>
      document.querySelector('[data-message-id="near"].chat-msg-area__msg--highlight');

    // A: not loaded, so the conversation reopens and searches back for it.
    await user.click(await findQuote());
    await waitFor(() =>
      expect(mockFetchChannelMessages).toHaveBeenCalledWith(
        "source",
        "p1",
        expect.any(AbortSignal),
      ),
    );
    // B, while A's page is still on its way: loaded, so jumped to in place.
    await user.click(
      await screen.findByRole("button", { name: "Ir para mensagem original de Bruno" }),
    );
    await waitFor(() => expect(nearHighlighted()).not.toBeNull());
    expect(screen.getByTestId("location-search")).toHaveTextContent("?message=near");

    // A's page answers late: it is history like any other, not a destination.
    await act(async () =>
      resolveOlder({
        messages: [makeMessage({ id: "original", bodyText: "pagina 1" })],
        nextCursor: "",
      }),
    );

    expect(await screen.findByText("pagina 1")).toBeInTheDocument();
    expect(originalHighlighted()).toBeNull();
    expect(nearHighlighted()).not.toBeNull();
    expect(screen.getByTestId("location-search")).toHaveTextContent("?message=near");
    // The opening and A's reopening; B, already loaded, refetched nothing.
    expect(newestPageLoads()).toBe(2);
    expect(screen.queryByTestId("message-target-missed")).not.toBeInTheDocument();
  });

  it("follows a missed quote once a later page brought its original in, when asked again", async () => {
    const user = userEvent.setup();
    // A sits past the bounded search; B is on the newest page.
    mockFetchChannelMessages.mockImplementation((_id: string, cursor?: string) => {
      const n = cursor ? Number(cursor.slice(1)) : 0;
      if (n > 0) {
        return Promise.resolve({
          messages: [
            makeMessage({ id: n === 12 ? "original" : `h-${n}`, bodyText: `pagina ${n}` }),
          ],
          nextCursor: n === 12 ? "" : `p${n + 1}`,
        });
      }
      return Promise.resolve({
        messages: [
          makeMessage({ id: "near", bodyText: "logo acima" }),
          makeMessage({
            id: "reply-b",
            bodyText: "sobre o recente",
            quoted: { ...quoteOf("near"), authorDisplayName: "Bruno" },
          }),
          makeMessage({ id: "reply", bodyText: "resposta recente", quoted: quoteOf("original") }),
        ],
        nextCursor: "p1",
      });
    });
    openQuotingConversation();

    // A: the bounded search gives up on it.
    await user.click(await findQuote());
    expect(await screen.findByTestId("message-target-missed")).toBeInTheDocument();
    // B: loaded, followed in place.
    await user.click(
      await screen.findByRole("button", { name: "Ir para mensagem original de Bruno" }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("location-search")).toHaveTextContent("?message=near"),
    );
    // The reader pages back by hand until A is loaded: nobody asked to go there.
    for (const n of [11, 12]) {
      act(() => {
        capturedIOCallback?.(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      });
      expect(await screen.findByText(`pagina ${n}`)).toBeInTheDocument();
    }
    expect(originalHighlighted()).toBeNull();

    // A, asked for again: a new request, not the one that was missed.
    await user.click(await findQuote());

    await waitFor(() => expect(originalHighlighted()).not.toBeNull());
    expect(screen.getByTestId("location-search")).toHaveTextContent("?message=original");
    expect(screen.queryByTestId("message-target-missed")).not.toBeInTheDocument();
    // Loaded, so followed in place: the opening and A's one reopening only.
    expect(newestPageLoads()).toBe(2);

    // And once more: each activation travels, none reloads.
    const trips = travelled().length;
    await user.click(await findQuote());
    await waitFor(() => expect(travelled()).toHaveLength(trips + 1));
    expect(newestPageLoads()).toBe(2);
  });

  it("loads older messages when top sentinel becomes visible and renders them", async () => {
    const cursor = "dGVzdC1jdXJzb3I";
    const oldMsg = makeMessage({ id: "old-1", bodyText: "Mensagem antiga" });
    const newMsg = makeMessage({ id: "new-1", bodyText: "Mensagem recente" });

    mockFetchChannelMessages
      .mockResolvedValueOnce({ messages: [newMsg], nextCursor: cursor })
      .mockResolvedValueOnce({ messages: [oldMsg], nextCursor: "" });

    renderChannelArea();

    // Wait for first page to render.
    await waitFor(() => {
      expect(screen.getByText("Mensagem recente")).toBeInTheDocument();
    });

    // Simulate user scrolling to top — IntersectionObserver fires.
    act(() => {
      capturedIOCallback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });

    // Older message should appear.
    await waitFor(() => {
      expect(screen.getByText("Mensagem antiga")).toBeInTheDocument();
    });
    // Recent message still visible (no replacement).
    expect(screen.getByText("Mensagem recente")).toBeInTheDocument();
    // fetchChannelMessages called twice: initial + loadMore with cursor.
    expect(mockFetchChannelMessages).toHaveBeenCalledTimes(2);
    expect(mockFetchChannelMessages).toHaveBeenNthCalledWith(
      2,
      "geral",
      cursor,
      expect.any(AbortSignal),
    );
  });

  it("shows loading indicator while older messages are fetching", async () => {
    const cursor = "dGVzdA";
    let resolveLoadMore: (p: MessagePage) => void;
    const loadMorePromise = new Promise<MessagePage>((r) => (resolveLoadMore = r));

    mockFetchChannelMessages
      .mockResolvedValueOnce({ messages: [makeMessage({ id: "m1" })], nextCursor: cursor })
      .mockReturnValueOnce(loadMorePromise);

    renderChannelArea();
    await waitFor(() => expect(screen.getAllByTestId("chat-msg-bubble")).toHaveLength(1));

    act(() => {
      capturedIOCallback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });

    expect(await screen.findByTestId("load-more-indicator")).toBeInTheDocument();

    resolveLoadMore!({ messages: [], nextCursor: "" });
    await waitFor(() =>
      expect(screen.queryByTestId("load-more-indicator")).not.toBeInTheDocument(),
    );
  });

  it("does not call loadMore when nextCursor is empty (hasMore=false)", async () => {
    mockFetchChannelMessages.mockResolvedValue({ messages: [makeMessage()], nextCursor: "" });

    renderChannelArea();
    await waitFor(() => expect(screen.getAllByTestId("chat-msg-bubble")).toHaveLength(1));

    // With hasMore=false no IntersectionObserver is created, so callback is null.
    // Invoking it (a no-op) should not trigger a second fetch.
    act(() => {
      capturedIOCallback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });

    expect(mockFetchChannelMessages).toHaveBeenCalledTimes(1);
  });

  it("does not duplicate messages returned by both pages", async () => {
    const cursor = "dGVzdC1jdXJzb3I";
    const dupMsg = makeMessage({ id: "dup-1", bodyText: "Mensagem duplicada" });
    const uniqueOld = makeMessage({ id: "old-2", bodyText: "Mensagem única antiga" });

    mockFetchChannelMessages
      .mockResolvedValueOnce({ messages: [dupMsg], nextCursor: cursor })
      .mockResolvedValueOnce({ messages: [uniqueOld, dupMsg], nextCursor: "" });

    renderChannelArea();
    await waitFor(() => expect(screen.getByText("Mensagem duplicada")).toBeInTheDocument());

    act(() => {
      capturedIOCallback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });

    await waitFor(() => expect(screen.getByText("Mensagem única antiga")).toBeInTheDocument());

    // Duplicate message should appear exactly once despite being in both pages.
    expect(screen.getAllByText("Mensagem duplicada")).toHaveLength(1);
  });

  it("DM: loads older messages on scroll to top", async () => {
    const cursor = "ZG0tY3Vyc29y";
    const oldMsg = makeMessage({ id: "dm-old-1", bodyText: "DM antiga" });
    const newMsg = makeMessage({ id: "dm-new-1", bodyText: "DM recente" });

    mockFetchDMMessages
      .mockResolvedValueOnce({ messages: [newMsg], nextCursor: cursor })
      .mockResolvedValueOnce({ messages: [oldMsg], nextCursor: "" });

    renderDMArea();

    await waitFor(() => expect(screen.getByText("DM recente")).toBeInTheDocument());

    act(() => {
      capturedIOCallback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });

    await waitFor(() => expect(screen.getByText("DM antiga")).toBeInTheDocument());
    expect(mockFetchDMMessages).toHaveBeenCalledTimes(2);
    expect(mockFetchDMMessages).toHaveBeenNthCalledWith(
      2,
      "dm-juliane",
      cursor,
      expect.any(AbortSignal),
    );
  });

  // ── IO loop prevention ──────────────────────────────────────────────────────

  it("does not loop-fetch when sentinel stays visible after loadingMore resets", async () => {
    // This test uses an auto-firing mock: observe() immediately triggers the callback
    // to simulate a sentinel that never leaves the viewport. With the old implementation
    // (loadingMore in effect deps), recreating the observer after each fetch would cause
    // an extra fetch per cycle. With the new implementation ([hasMore] deps only), the
    // observer is not recreated when loadingMore changes, so no extra fetch occurs.
    let observeCallCount = 0;
    let localCaptured: IntersectionObserverCallback | null = null;
    class AutoFireMockIO {
      constructor(cb: IntersectionObserverCallback) {
        localCaptured = cb;
      }
      observe = vi.fn(() => {
        observeCallCount++;
        localCaptured?.(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      });
      disconnect = vi.fn();
      unobserve = vi.fn();
    }
    vi.stubGlobal("IntersectionObserver", AutoFireMockIO);

    const cursor = "bG9vcC1jdXJzb3I";
    mockFetchChannelMessages
      .mockResolvedValueOnce({
        messages: [makeMessage({ id: "n1", bodyText: "Nova" })],
        nextCursor: cursor,
      })
      .mockResolvedValueOnce({
        messages: [makeMessage({ id: "o1", bodyText: "Antiga" })],
        nextCursor: "",
      });

    renderChannelArea();

    // Wait for both fetches to complete (initial + one loadMore triggered by auto-fire).
    await waitFor(() => expect(screen.getByText("Antiga")).toBeInTheDocument());

    // The top (loadMore) sentinel's observer was created once (when hasMore
    // became true) and observe() fired once; after prepend, hasMore=false →
    // effect re-runs with !hasMore → returns early, no new observer. The
    // bottom (#492) sentinel mounts exactly once regardless of hasMore and
    // contributes its own single observe() call — it does not loop either,
    // since its effect has no hasMore/messages dependency to re-run on.
    expect(observeCallCount).toBe(2);
    // Exactly two fetches: initial load + one loadMore. The bottom sentinel's
    // auto-fire never triggers a fetch of its own.
    expect(mockFetchChannelMessages).toHaveBeenCalledTimes(2);
  });

  it("fires only one loadMore fetch when IO callback fires twice in the same tick", async () => {
    // Verifies that stateRef.current.loadingMore is updated synchronously inside
    // loadMore() so that a second IO callback in the same act() — before React
    // re-renders — fails the guard and does not dispatch a duplicate request.
    const cursor = "ZG91YmxlY3Vyc29y";
    mockFetchChannelMessages
      .mockResolvedValueOnce({ messages: [makeMessage({ id: "n1" })], nextCursor: cursor })
      .mockResolvedValueOnce({ messages: [makeMessage({ id: "o1" })], nextCursor: "" });

    renderChannelArea();
    await waitFor(() => expect(screen.getAllByTestId("chat-msg-bubble")).toHaveLength(1));

    // Fire the IO callback twice in the same act() — simulates two rapid sentinel
    // visibility events before the next React render. Only one loadMore should start.
    act(() => {
      capturedIOCallback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
      capturedIOCallback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });

    await waitFor(() => expect(screen.getAllByTestId("chat-msg-bubble")).toHaveLength(2));

    // Initial load (1) + exactly one loadMore (1) = 2 total calls.
    expect(mockFetchChannelMessages).toHaveBeenCalledTimes(2);
  });

  // ── loadMore error recovery ─────────────────────────────────────────────────

  it("loadingMore resets to false when loadMore fetch fails", async () => {
    const cursor = "ZXJyb3JDdXJzb3I";
    mockFetchChannelMessages
      .mockResolvedValueOnce({ messages: [makeMessage({ id: "m1" })], nextCursor: cursor })
      .mockRejectedValueOnce(new Error("network error"));

    renderChannelArea();
    await waitFor(() => expect(screen.getAllByTestId("chat-msg-bubble")).toHaveLength(1));

    act(() => {
      capturedIOCallback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });

    // Loading indicator appears then disappears as error resets loadingMore.
    await waitFor(() =>
      expect(screen.queryByTestId("load-more-indicator")).not.toBeInTheDocument(),
    );
    // Component is still usable — messages still visible.
    expect(screen.getAllByTestId("chat-msg-bubble")).toHaveLength(1);
  });

  // ── Scroll behavior ─────────────────────────────────────────────────────────

  it("does not call scrollIntoView on prepend (scroll delta is used instead)", async () => {
    const cursor = "cHJlcGVuZEN1cnNvcg";
    mockFetchChannelMessages
      .mockResolvedValueOnce({ messages: [makeMessage({ id: "n1" })], nextCursor: cursor })
      .mockResolvedValueOnce({ messages: [makeMessage({ id: "o1" })], nextCursor: "" });

    renderChannelArea();

    // Wait for first page AND for the IntersectionObserver to be registered (useEffect
    // has run). In slow CI environments waitFor can return as soon as the DOM condition
    // is met, before the [hasMore] effect has fully committed. Combining both checks in
    // one waitFor guarantees capturedIOCallback is non-null before we fire it.
    await waitFor(() => {
      expect(screen.getAllByTestId("chat-msg-bubble")).toHaveLength(1);
      expect(capturedIOCallback).not.toBeNull();
    });

    // beforeEach sets window.Element.prototype.scrollIntoView = vi.fn().
    // Clear its call history here to only count calls triggered by prepend.
    const scrollMock = window.Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    scrollMock.mockClear();

    act(() => {
      capturedIOCallback!(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });

    await waitFor(() => expect(screen.getAllByTestId("chat-msg-bubble")).toHaveLength(2));

    // Prepend must not call scrollIntoView (it uses scrollTop delta instead).
    expect(scrollMock).not.toHaveBeenCalled();
  });

  it("returns the viewport to the end when a message is sent (append)", async () => {
    mockFetchChannelMessages.mockResolvedValue({
      messages: [makeMessage({ id: "m1" })],
      nextCursor: "",
    });
    mockPostChannelMessage.mockResolvedValue(makeMessage({ id: "m2", bodyText: "Enviada" }));

    renderChannelArea();
    await waitFor(() => expect(screen.getAllByTestId("chat-msg-bubble")).toHaveLength(1));

    // A reader up in the history, with the geometry jsdom lays out for nobody.
    const list = screen.getByRole("log");
    settleListLayout(list, 1000, 400);
    userScrollTo(list, 0);

    const input = screen.getByTestId("chat-composer-input");
    await fillEditor(input, "Enviada");
    await userEvent.click(screen.getByTestId("chat-send-btn"));

    await waitFor(() => expect(screen.getByText("Enviada")).toBeInTheDocument());

    // #880: sending is an explicit intent to come back to the present, and it
    // gets there through the same navigator the button uses — a scroll
    // position derived from the layout, rather than a scrollIntoView aimed at
    // a sentinel whose own position trails that layout by a commit.
    await waitFor(() => expect(list.scrollTop).toBe(600));
  });
});

// ── Security: no runtime fixture import ──────────────────────────────────────

describe("ChatMessageArea — no runtime fixture import", () => {
  it("ChatMessageArea.tsx does not import from chatFixtures", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const src = readFileSync(resolve(__dirname, "ChatMessageArea.tsx"), "utf-8");
    expect(src).not.toMatch(/from\s+["'].*chatFixtures/);
    expect(src).not.toMatch(/import\s*\(["'].*chatFixtures/);
  });

  it("useMessages.ts does not import from chatFixtures", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const src = readFileSync(resolve(__dirname, "useMessages.ts"), "utf-8");
    expect(src).not.toMatch(/from\s+["'].*chatFixtures/);
    expect(src).not.toMatch(/import\s*\(["'].*chatFixtures/);
  });
});

// ── Route decoding ────────────────────────────────────────────────────────────

describe("ChatMessageArea — route decoding", () => {
  it("uses the canonical UUID identity for REST and target-scoped data", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    const canonical = "550e8400-e29b-41d4-a716-446655440000";

    renderChannelArea("550E8400-E29B-41D4-A716-446655440000");

    await waitFor(() => expect(mockFetchChannelMessages).toHaveBeenCalled());
    expect(mockFetchChannelMessages).toHaveBeenCalledWith(
      canonical,
      undefined,
      expect.any(AbortSignal),
    );
    expect(mockFetchPins).toHaveBeenCalledWith(
      { kind: "channel", id: canonical },
      expect.any(AbortSignal),
    );
  });

  it("decodes percent-encoded channel ID correctly", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);

    // Proves decoding happens before the id is matched against the sidebar
    // payload: the route carries the encoded form, the fixture only the
    // decoded one, so the header can resolve the name only if the two IDs
    // were reconciled correctly (issue #475 removed the raw-id fallback that
    // used to make this indirection unnecessary to prove).
    render(
      <MemoryRouter initialEntries={["/chat/channel/equipe%20infra"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "me-123",
                  workspaceId: "workspace-1",
                  channels: [
                    { id: "equipe infra", name: "Equipe Infra", type: "public", canWrite: true },
                  ],
                  dms: [],
                }}
              />
            }
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    const header = await screen.findByTestId("chat-msg-header");
    expect(header).toHaveTextContent("Equipe Infra");
  });

  it("does not crash with malformed percent-encoded ID", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);

    render(
      <MemoryRouter initialEntries={["/chat/channel/%"]}>
        <Routes>
          <Route path="/chat/channel/:id" element={<ChatMessageArea kind="channel" />} />
        </Routes>
      </MemoryRouter>,
    );

    // Must not throw; area should mount with whatever raw value is available.
    expect(await screen.findByTestId("chat-message-area")).toBeInTheDocument();
  });
});

// ── Outlet context helper ─────────────────────────────────────────────────────

/**
 * The shell, as far as these tests need one.
 *
 * Faithful to AppShell in the three things that matter for the open-DM flow
 * (issue #895): it owns one coordinator, it hands that coordinator to the
 * conversation *and* to a real SidebarDetailsPanel, and it is the single place
 * a refusal is drawn. ChatMessageArea owns none of those any more, so a parent
 * that did not provide them would be testing a component wired to nothing.
 *
 * The sidebar's target is state here rather than a prop, because that is the
 * point of several tests below: a panel closing, or turning to a different
 * conversation, changes nothing about the route.
 */
function ParentWithContext({
  ctx,
  sidebarTargets,
  onRender,
  onNavigate,
}: {
  ctx: ChatOutletContext;
  /** Renders a real sidebar details panel, switchable between these targets. */
  sidebarTargets?: SidebarDetailsTarget[];
  /** Counts this component's renders — the shell's, and so the whole tree's. */
  onRender?: () => void;
  onNavigate?: (path: string) => void;
}) {
  const routerNavigate = useNavigate();
  onRender?.();
  const navigate = (path: string) => {
    onNavigate?.(path);
    routerNavigate(path);
  };
  const coordinator = useDirectMessageCoordinator({
    currentUserId: ctx.currentUserId,
    refreshConversations: ctx.refreshConversations,
    navigate,
  });
  const [sidebarTarget, setSidebarTarget] = useState<SidebarDetailsTarget | null>(null);
  return (
    <div>
      <Outlet context={{ ...ctx, directMessage: coordinator }} />
      {sidebarTargets?.map((target) => (
        <button
          key={target.id}
          type="button"
          onClick={() => setSidebarTarget(target)}
          data-testid={`harness-open-${target.id}`}
        >
          abrir painel {target.id}
        </button>
      ))}
      {sidebarTargets && (
        <button
          type="button"
          onClick={() => setSidebarTarget(null)}
          data-testid="harness-close-sidebar"
        >
          fechar painel
        </button>
      )}
      {sidebarTargets && (
        <SidebarDetailsPanel
          target={sidebarTarget}
          currentUserId={ctx.currentUserId}
          workspaceId="workspace-1"
          canonicalName=""
          coordinator={coordinator}
          onClose={() => setSidebarTarget(null)}
        />
      )}
      <HarnessDirectMessageError coordinator={coordinator} />
    </div>
  );
}

/** AppShell's single error renderer, in the harness's own words. */
function HarnessDirectMessageError({ coordinator }: { coordinator: DirectMessageCoordinator }) {
  const error = useDirectMessageError(coordinator);
  if (!error) return null;
  return <p role="alert">{error}</p>;
}

/**
 * Two real surfaces of the shell, one open-DM flow (issue #895).
 *
 * The timeline and a details panel opened from the sidebar are on screen
 * together and both can address the same person. Two things went wrong in turn:
 * a registry per surface meant two POSTs for one person, and then a single
 * shared *snapshot* meant every pending change re-rendered the whole tree. So
 * this mounts both real surfaces under one real coordinator and asserts the
 * consequences — one request, one navigation, one alert, and a shell that does
 * not re-render because somebody became pending.
 *
 * The sidebar panel is the real component, not a stand-in: its lifetime is the
 * conversation it is describing, and only the real one has that.
 */
describe("ChatMessageArea — one open-DM flow across real surfaces (issue #895)", () => {
  const recipientId = "other-456";
  const groupA: SidebarDetailsTarget = { kind: "group", id: "conv-a" };
  const groupB: SidebarDetailsTarget = { kind: "group", id: "conv-b" };

  function groupDetailsFor(id: string) {
    return {
      kind: "group" as const,
      id,
      name: `Grupo ${id}`,
      description: "",
      createdAt: "2026-01-01T00:00:00.000Z",
      participantCount: 3,
      participants: [
        { userId: "me-123", displayName: "Eu" },
        { userId: recipientId, displayName: "Fernanda" },
        { userId: "other-789", displayName: "Marina" },
      ],
      canManageMembers: false,
    };
  }

  function renderShell(
    options: { onRender?: () => void; onNavigate?: (path: string) => void } = {},
  ) {
    return render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{ currentUserId: "me-123", workspaceId: "workspace-1", channels: [], dms: [] }}
                sidebarTargets={[groupA, groupB]}
                onRender={options.onRender}
                onNavigate={options.onNavigate}
              />
            }
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
  }

  /** The roster row for a person inside the sidebar's panel. */
  function rosterRow(displayName: string) {
    return screen.getByRole("button", {
      name: new RegExp(`^Abrir conversa com ${displayName}\\.`),
    });
  }

  /** The timeline's author action for the message Fernanda sent. */
  function timelineAuthorAction() {
    return screen.findByRole("button", { name: "Abrir conversa com Fernanda" });
  }

  async function openSidebar(target: SidebarDetailsTarget, participantName: string) {
    fireEvent.click(screen.getByTestId(`harness-open-${target.id}`));
    return waitFor(() => rosterRow(participantName));
  }

  let resolveOpen!: (value: { conversationId: string; created: boolean }) => void;
  let rejectOpen!: (cause: unknown) => void;

  beforeEach(() => {
    mockGetOrCreateDirectDM.mockReturnValue(
      new Promise((resolve, reject) => {
        resolveOpen = resolve as typeof resolveOpen;
        rejectOpen = reject;
      }),
    );
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ senderId: recipientId, senderDisplayName: "Fernanda" })]),
    );
    mockFetchGroupDetails.mockImplementation((conversationId: string) =>
      Promise.resolve(groupDetailsFor(conversationId)),
    );
  });

  it("sends one request when the timeline starts and the sidebar joins", async () => {
    const navigations: string[] = [];
    renderShell({ onNavigate: (path) => navigations.push(path) });

    fireEvent.click(await timelineAuthorAction());
    expect(mockGetOrCreateDirectDM).toHaveBeenCalledTimes(1);

    const row = await openSidebar(groupA, "Fernanda");
    fireEvent.click(row);
    fireEvent.click(row);

    // One registry: the panel found the recipient already being resolved and
    // joined the request in flight rather than sending another.
    expect(mockGetOrCreateDirectDM).toHaveBeenCalledTimes(1);
    expect(row).toHaveAttribute("aria-busy", "true");

    await act(async () => {
      resolveOpen({ conversationId: "dm-456", created: true });
    });
    // One result, one navigation — not one per waiting origin.
    expect(navigations).toEqual(["/chat/dm/dm-456"]);
  });

  it("sends one request when the sidebar starts and the timeline joins", async () => {
    const navigations: string[] = [];
    renderShell({ onNavigate: (path) => navigations.push(path) });

    fireEvent.click(await openSidebar(groupA, "Fernanda"));
    expect(mockGetOrCreateDirectDM).toHaveBeenCalledTimes(1);

    fireEvent.click(await timelineAuthorAction());
    expect(mockGetOrCreateDirectDM).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveOpen({ conversationId: "dm-456", created: true });
    });
    expect(navigations).toEqual(["/chat/dm/dm-456"]);
  });

  it("does not navigate for a panel that closed, with the route never moving", async () => {
    const navigations: string[] = [];
    renderShell({ onNavigate: (path) => navigations.push(path) });

    fireEvent.click(await openSidebar(groupA, "Fernanda"));
    expect(mockGetOrCreateDirectDM).toHaveBeenCalledTimes(1);

    // Closing is this panel's whole lifetime ending. The route is untouched,
    // which is exactly why it could never have expressed this.
    fireEvent.click(screen.getByTestId("harness-close-sidebar"));
    await act(async () => {
      resolveOpen({ conversationId: "dm-456", created: true });
    });

    expect(navigations).toEqual([]);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("does not navigate for a panel that turned to another conversation", async () => {
    const navigations: string[] = [];
    renderShell({ onNavigate: (path) => navigations.push(path) });

    fireEvent.click(await openSidebar(groupA, "Fernanda"));
    expect(mockGetOrCreateDirectDM).toHaveBeenCalledTimes(1);

    // Same panel, different conversation, same route: a new lifetime, and the
    // previous one released.
    fireEvent.click(screen.getByTestId(`harness-open-${groupB.id}`));
    await act(async () => {
      resolveOpen({ conversationId: "dm-456", created: true });
    });

    expect(navigations).toEqual([]);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // And the panel still works under its new lifetime.
    mockGetOrCreateDirectDM.mockReturnValue(new Promise(() => {}));
    fireEvent.click(await waitFor(() => rosterRow("Marina")));
    expect(mockGetOrCreateDirectDM).toHaveBeenLastCalledWith("other-789", expect.any(AbortSignal));
  });

  it("keeps an operation the timeline still wants when the panel that started it closes", async () => {
    // The timeline joins through a mention rather than the author action: the
    // author button disables itself while its recipient is pending, so it
    // cannot express a second interest, and a mention stays activatable.
    const mentionId = "11111111-1111-1111-1111-111111111111";
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({ bodyText: `Oi @[Fernanda](mention:user:${mentionId})`, bodyFormat: "v3" }),
      ]),
    );
    mockFetchGroupDetails.mockImplementation((conversationId: string) =>
      Promise.resolve({
        ...groupDetailsFor(conversationId),
        participants: [
          { userId: "me-123", displayName: "Eu" },
          { userId: mentionId, displayName: "Fernanda" },
        ],
      }),
    );
    const navigations: string[] = [];
    renderShell({ onNavigate: (path) => navigations.push(path) });

    fireEvent.click(await openSidebar(groupA, "Fernanda"));
    expect(mockGetOrCreateDirectDM).toHaveBeenCalledTimes(1);

    // The timeline joins the very same operation.
    fireEvent.click(await screen.findByRole("button", { name: "Abrir conversa com Fernanda" }));
    expect(mockGetOrCreateDirectDM).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("harness-close-sidebar"));
    await act(async () => {
      resolveOpen({ conversationId: "dm-456", created: true });
    });

    // Releasing one origin must not cancel what another is still waiting for,
    // and the surviving origin still gets exactly one navigation.
    expect(navigations).toEqual(["/chat/dm/dm-456"]);
  });

  it("keeps different recipients independent when their origin goes away", async () => {
    const started: string[] = [];
    mockGetOrCreateDirectDM.mockImplementation((userId: string) => {
      started.push(userId);
      return new Promise(() => {});
    });
    renderShell();

    fireEvent.click(await openSidebar(groupA, "Fernanda"));
    fireEvent.click(rosterRow("Marina"));

    // Two people, two operations: deduplication is per recipient and never
    // collapses different ones.
    expect(started).toEqual([recipientId, "other-789"]);
    expect(rosterRow("Fernanda")).toHaveAttribute("aria-busy", "true");
    expect(rosterRow("Marina")).toHaveAttribute("aria-busy", "true");

    fireEvent.click(screen.getByTestId("harness-close-sidebar"));
    expect(started).toEqual([recipientId, "other-789"]);
  });

  it("announces one failure once, and nothing at all for a panel that closed", async () => {
    renderShell();

    fireEvent.click(await openSidebar(groupA, "Fernanda"));
    await act(async () => {
      rejectOpen(new ApiRequestError(404, "not_found", "user not available"));
    });

    const message = "Esta pessoa não está mais disponível para conversa direta.";
    expect(
      screen.getAllByRole("alert").filter((alert) => alert.textContent === message),
    ).toHaveLength(1);

    // A second attempt whose origin is gone before it fails publishes nothing,
    // so no refusal outlives the surface that asked for it.
    mockGetOrCreateDirectDM.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectOpen = reject;
      }),
    );
    fireEvent.click(rosterRow("Marina"));
    fireEvent.click(screen.getByTestId("harness-close-sidebar"));
    await act(async () => {
      rejectOpen(new ApiRequestError(500, "internal", "boom"));
    });

    expect(screen.queryByText("Não foi possível abrir a conversa. Tente novamente.")).toBeNull();
  });

  it("does not re-render the shell — and so the conversation — for a sidebar pending change", async () => {
    let renders = 0;
    renderShell({ onRender: () => (renders += 1) });
    const row = await openSidebar(groupA, "Fernanda");
    const rendersBeforeOpening = renders;

    fireEvent.click(row);

    // The row learned it is pending and the shell did not. Everything the
    // conversation is — ChatShell, ChatMessageArea, the timeline, every message
    // row — is below this component, so a shell that does not re-render is a
    // tree that does not re-render. Before the coordinator, the capability
    // itself changed identity here on every pending change and invalidated all
    // of it.
    expect(row).toHaveAttribute("aria-busy", "true");
    expect(renders).toBe(rendersBeforeOpening);

    await act(async () => {
      resolveOpen({ conversationId: "dm-456", created: true });
    });
  });

  it("does not re-render the shell for a failure either", async () => {
    let renders = 0;
    renderShell({ onRender: () => (renders += 1) });
    const row = await openSidebar(groupA, "Fernanda");
    const rendersBeforeOpening = renders;

    fireEvent.click(row);
    await act(async () => {
      rejectOpen(new ApiRequestError(500, "internal", "boom"));
    });

    // Drawn by the one component that subscribes to the error, and by nothing
    // above it.
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(renders).toBe(rendersBeforeOpening);
  });
});

function CurrentPath() {
  return <span data-testid="current-path">{useLocation().pathname}</span>;
}

// ── Message alignment ─────────────────────────────────────────────────────────

describe("ChatMessageArea — message alignment", () => {
  it("own message has --mine modifier class", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ senderId: "me-123", senderDisplayName: "Me" })]),
    );

    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat/channel"
            element={
              <ParentWithContext
                ctx={{ currentUserId: "me-123", workspaceId: "workspace-1", channels: [], dms: [] }}
              />
            }
          >
            <Route path=":id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    const bubble = await screen.findByTestId("chat-msg-bubble");
    expect(bubble.className).toContain("chat-msg-area__msg--mine");
  });

  it("other user message does not have --mine modifier class", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ senderId: "other-456", senderDisplayName: "Outro" })]),
    );

    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat/channel"
            element={
              <ParentWithContext
                ctx={{ currentUserId: "me-123", workspaceId: "workspace-1", channels: [], dms: [] }}
              />
            }
          >
            <Route path=":id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    const bubble = await screen.findByTestId("chat-msg-bubble");
    expect(bubble.className).not.toContain("chat-msg-area__msg--mine");
  });
});

// ── Sender display name ───────────────────────────────────────────────────────

describe("ChatMessageArea — sender display", () => {
  it("shows senderDisplayName in sender span", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          senderId: "other-456",
          senderDisplayName: "Fernanda Nicácio",
          senderEmail: "",
        }),
      ]),
    );
    renderChannelArea();

    await waitFor(() => {
      expect(screen.getByTestId("chat-msg-sender")).toHaveTextContent("Fernanda Nicácio");
    });
  });

  it("falls back to senderEmail when senderDisplayName is empty", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          senderId: "other-456",
          senderDisplayName: "",
          senderEmail: "fernanda@example.com",
        }),
      ]),
    );
    renderChannelArea();

    await waitFor(() => {
      expect(screen.getByTestId("chat-msg-sender")).toHaveTextContent("fernanda@example.com");
    });
  });

  it("falls back to senderId prefix when both display fields are empty", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          senderId: "abcdef12-0000-0000-0000-000000000000",
          senderDisplayName: "",
          senderEmail: "",
        }),
      ]),
    );
    renderChannelArea();

    await waitFor(() => {
      expect(screen.getByTestId("chat-msg-sender")).toHaveTextContent("abcdef12");
    });
  });

  it("renders another sender name as an accessible DM action", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ senderId: "other-456", senderDisplayName: "Fernanda" })]),
    );
    renderChannelAreaForUser("me-123");

    const sender = await screen.findByRole("button", {
      name: "Abrir conversa com Fernanda",
    });
    expect(sender).toHaveAttribute("type", "button");
    sender.focus();
    expect(sender).toHaveFocus();
  });

  it("opens the canonical DM from the sender id, refreshes sidebar, and navigates", async () => {
    const refreshConversations = vi.fn();
    mockGetOrCreateDirectDM.mockResolvedValue({
      conversationId: "dm/with space",
      created: false,
    });
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ senderId: "other-456", senderDisplayName: "Fernanda" })]),
    );

    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "me-123",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [],
                  refreshConversations,
                }}
              />
            }
          >
            <Route
              path="channel/:id"
              element={
                <>
                  <ChatMessageArea kind="channel" />
                  <CurrentPath />
                </>
              }
            />
            <Route path="dm/:id" element={<CurrentPath />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    await userEvent.click(
      await screen.findByRole("button", { name: "Abrir conversa com Fernanda" }),
    );

    await waitFor(() => expect(mockGetOrCreateDirectDM).toHaveBeenCalledTimes(1));
    expect(mockGetOrCreateDirectDM).toHaveBeenCalledWith("other-456", expect.any(AbortSignal));
    await waitFor(() => expect(refreshConversations).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId("current-path")).toHaveTextContent(
      "/chat/dm/dm%2Fwith%20space",
    );
  });

  it("keyboard activation opens a DM", async () => {
    const user = userEvent.setup();
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ senderId: "other-456", senderDisplayName: "Fernanda" })]),
    );
    renderChannelAreaForUser("me-123");

    const sender = await screen.findByRole("button", { name: "Abrir conversa com Fernanda" });
    sender.focus();
    await user.keyboard("{Enter}");

    await waitFor(() =>
      expect(mockGetOrCreateDirectDM).toHaveBeenCalledWith("other-456", expect.any(AbortSignal)),
    );
  });

  it("coalesces rapid repeated opens per recipient and communicates pending state", async () => {
    let resolveOpen!: (value: { conversationId: string; created: boolean }) => void;
    mockGetOrCreateDirectDM.mockReturnValue(
      new Promise((resolve) => {
        resolveOpen = resolve;
      }),
    );
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ senderId: "other-456", senderDisplayName: "Fernanda" })]),
    );
    renderChannelAreaForUser("me-123");

    const sender = await screen.findByRole("button", { name: "Abrir conversa com Fernanda" });
    fireEvent.click(sender);
    fireEvent.click(sender);

    expect(mockGetOrCreateDirectDM).toHaveBeenCalledTimes(1);
    expect(sender).toHaveAttribute("aria-busy", "true");
    expect(sender).toBeDisabled();

    resolveOpen({ conversationId: "dm-456", created: true });
    await waitFor(() => expect(sender).not.toBeDisabled());
  });

  it("allows independent pending opens for different recipients", async () => {
    mockGetOrCreateDirectDM.mockImplementation(() => new Promise(() => {}));
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({ id: "msg-fernanda", senderId: "user-1", senderDisplayName: "Fernanda" }),
        makeMessage({ id: "msg-marcos", senderId: "user-2", senderDisplayName: "Marcos" }),
      ]),
    );
    renderChannelAreaForUser("me-123");

    const fernanda = await screen.findByRole("button", {
      name: "Abrir conversa com Fernanda",
    });
    const marcos = screen.getByRole("button", { name: "Abrir conversa com Marcos" });
    fireEvent.click(fernanda);
    fireEvent.click(marcos);

    expect(mockGetOrCreateDirectDM).toHaveBeenCalledTimes(2);
    expect(fernanda).toBeDisabled();
    expect(marcos).toBeDisabled();
  });

  it("invalidates a pending author DM open when the reused area changes channel", async () => {
    const refreshConversations = vi.fn();
    let resolveOpen!: (value: { conversationId: string; created: boolean }) => void;
    let capturedSignal: AbortSignal | undefined;
    mockGetOrCreateDirectDM.mockImplementation((_otherUserId, signal) => {
      capturedSignal = signal;
      return new Promise((resolve) => {
        resolveOpen = resolve;
      });
    });
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ senderId: "other-456", senderDisplayName: "Fernanda" })]),
    );

    function SwitchChannel() {
      const switchChannel = useNavigate();
      return (
        <>
          <button type="button" onClick={() => switchChannel("/chat/channel/B")}>
            Trocar canal
          </button>
          <CurrentPath />
        </>
      );
    }

    render(
      <MemoryRouter initialEntries={["/chat/channel/A"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "me-123",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [],
                  refreshConversations,
                }}
              />
            }
          >
            <Route
              path="channel/:id"
              element={
                <>
                  <ChatMessageArea kind="channel" />
                  <SwitchChannel />
                </>
              }
            />
            <Route path="dm/:id" element={<CurrentPath />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    const area = await screen.findByTestId("chat-message-area");
    fireEvent.click(screen.getByRole("button", { name: "Abrir conversa com Fernanda" }));
    fireEvent.click(screen.getByRole("button", { name: "Trocar canal" }));

    await waitFor(() =>
      expect(screen.getByTestId("current-path")).toHaveTextContent("/chat/channel/B"),
    );
    expect(screen.getByTestId("chat-message-area")).toBe(area);
    expect(capturedSignal?.aborted).toBe(true);

    await act(async () => {
      resolveOpen({ conversationId: "dm-from-A", created: true });
    });
    expect(refreshConversations).not.toHaveBeenCalled();
    expect(screen.getByTestId("current-path")).toHaveTextContent("/chat/channel/B");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps a new open registered when the invalidated operation settles late", async () => {
    const refreshConversations = vi.fn();
    const resolvers: Array<(value: { conversationId: string; created: boolean }) => void> = [];
    const signals: AbortSignal[] = [];
    mockGetOrCreateDirectDM.mockImplementation((_otherUserId, signal) => {
      if (signal) signals.push(signal);
      return new Promise((resolve) => resolvers.push(resolve));
    });
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ senderId: "other-456", senderDisplayName: "Fernanda" })]),
    );

    function SwitchChannel() {
      const switchChannel = useNavigate();
      return (
        <>
          <button type="button" onClick={() => switchChannel("/chat/channel/B")}>
            Trocar canal
          </button>
          <CurrentPath />
        </>
      );
    }

    render(
      <MemoryRouter initialEntries={["/chat/channel/A"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "me-123",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [],
                  refreshConversations,
                }}
              />
            }
          >
            <Route
              path="channel/:id"
              element={
                <>
                  <ChatMessageArea kind="channel" />
                  <SwitchChannel />
                </>
              }
            />
            <Route path="dm/:id" element={<CurrentPath />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Abrir conversa com Fernanda" }));
    fireEvent.click(screen.getByRole("button", { name: "Trocar canal" }));
    await waitFor(() => expect(signals[0]?.aborted).toBe(true));

    const senderInB = await screen.findByRole("button", {
      name: "Abrir conversa com Fernanda",
    });
    fireEvent.click(senderInB);
    expect(mockGetOrCreateDirectDM).toHaveBeenCalledTimes(2);
    expect(senderInB).toBeDisabled();

    await act(async () => {
      resolvers[0]({ conversationId: "dm-from-A", created: true });
    });
    expect(senderInB).toBeDisabled();
    expect(refreshConversations).not.toHaveBeenCalled();

    await act(async () => {
      resolvers[1]({ conversationId: "dm-from-B", created: true });
    });
    await waitFor(() => expect(refreshConversations).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId("current-path")).toHaveTextContent("/chat/dm/dm-from-B");
  });

  it("aborts a pending author DM open and skips refresh/navigation after unmount", async () => {
    const refreshConversations = vi.fn();
    let resolveOpen!: (value: { conversationId: string; created: boolean }) => void;
    let capturedSignal: AbortSignal | undefined;
    mockGetOrCreateDirectDM.mockImplementation((_otherUserId, signal) => {
      capturedSignal = signal;
      return new Promise((resolve) => {
        resolveOpen = resolve;
      });
    });
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ senderId: "other-456", senderDisplayName: "Fernanda" })]),
    );

    function LeaveConversation() {
      const navigateAway = useNavigate();
      return (
        <>
          <button type="button" onClick={() => navigateAway("/else")}>
            Sair da conversa
          </button>
          <CurrentPath />
        </>
      );
    }

    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "me-123",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [],
                  refreshConversations,
                }}
              />
            }
          >
            <Route
              path="channel/:id"
              element={
                <>
                  <ChatMessageArea kind="channel" />
                  <LeaveConversation />
                </>
              }
            />
            <Route path="dm/:id" element={<CurrentPath />} />
          </Route>
          <Route path="/else" element={<CurrentPath />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Abrir conversa com Fernanda" }));
    expect(mockGetOrCreateDirectDM).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Sair da conversa" }));
    expect(await screen.findByTestId("current-path")).toHaveTextContent("/else");
    expect(capturedSignal?.aborted).toBe(true);

    await act(async () => {
      resolveOpen({ conversationId: "dm-after-unmount", created: true });
    });
    expect(refreshConversations).not.toHaveBeenCalled();
    expect(screen.getByTestId("current-path")).toHaveTextContent("/else");
  });

  it("keeps the current conversation usable after a generic open failure", async () => {
    mockGetOrCreateDirectDM.mockRejectedValue(new ApiRequestError(403, "forbidden", "Forbidden"));
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          senderId: "other-456",
          senderDisplayName: "Fernanda",
          bodyText: "mensagem atual",
        }),
      ]),
    );
    renderChannelAreaForUser("me-123");

    await userEvent.click(
      await screen.findByRole("button", { name: "Abrir conversa com Fernanda" }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("abrir a conversa");
    expect(screen.getByText("mensagem atual")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Abrir conversa com Fernanda" })).toBeEnabled();
  });

  it("shows a distinct message when the recipient is no longer available (issue #795 §9)", async () => {
    // getOrCreateDirectDM answers a forbidden/unknown/ineligible target — a
    // suspended or removed account included — with 404 "user not available"
    // (dm_handler.go's writeDMConversationError), deliberately undifferentiated
    // server-side. Only this specific status gets its own copy; any other
    // failure (see the 403 test above) keeps the generic retry line.
    mockGetOrCreateDirectDM.mockRejectedValue(
      new ApiRequestError(404, "not_found", "user not available"),
    );
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          senderId: "other-456",
          senderDisplayName: "Fernanda",
          bodyText: "mensagem atual",
        }),
      ]),
    );
    renderChannelAreaForUser("me-123");

    await userEvent.click(
      await screen.findByRole("button", { name: "Abrir conversa com Fernanda" }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Esta pessoa não está mais disponível para conversa direta.",
    );
    expect(screen.getByText("mensagem atual")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Abrir conversa com Fernanda" })).toBeEnabled();
  });

  it("renders another sender name as a DM action in group DMs", async () => {
    mockFetchDMMessages.mockResolvedValue(
      messagePage([makeMessage({ senderId: "other-456", senderDisplayName: "Fernanda" })]),
    );

    render(
      <MemoryRouter initialEntries={["/chat/dm/group-1"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "me-123",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [{ id: "group-1", type: "group", name: "Grupo", participants: [] }],
                }}
              />
            }
          >
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    expect(
      await screen.findByRole("button", { name: "Abrir conversa com Fernanda" }),
    ).toBeInTheDocument();
  });

  it("does not add the issue #445 author action inside an open 1:1 DM", async () => {
    mockFetchDMMessages.mockResolvedValue(
      messagePage([makeMessage({ senderId: "other-456", senderDisplayName: "Fernanda" })]),
    );

    render(
      <MemoryRouter initialEntries={["/chat/dm/direct-1"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "me-123",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [
                    {
                      id: "direct-1",
                      type: "1:1",
                      name: "Fernanda",
                      participants: [],
                      counterpart: { userId: "other-456", displayName: "Fernanda" },
                    },
                  ],
                }}
              />
            }
          >
            <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId("chat-msg-sender")).toHaveTextContent("Fernanda");
    expect(
      screen.queryByRole("button", { name: "Abrir conversa com Fernanda" }),
    ).not.toBeInTheDocument();
  });

  it("own message does not show sender span", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ senderId: "me-123", senderDisplayName: "Me" })]),
    );

    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat/channel"
            element={
              <ParentWithContext
                ctx={{ currentUserId: "me-123", workspaceId: "workspace-1", channels: [], dms: [] }}
              />
            }
          >
            <Route path=":id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByTestId("chat-msg-bubble");
    expect(screen.queryByTestId("chat-msg-sender")).not.toBeInTheDocument();
  });
});

// ── #795 mention click opens a DM ──────────────────────────────────────────────

describe("ChatMessageArea — #795 mention click opens DM", () => {
  const anaId = "11111111-1111-1111-1111-111111111111";
  const anaMention = `Oi @[Ana](mention:user:${anaId})`;

  it("opens the mentioned user's DM, refreshes the sidebar, and navigates", async () => {
    const refreshConversations = vi.fn();
    mockGetOrCreateDirectDM.mockResolvedValue({ conversationId: "dm-ana", created: false });
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ bodyText: anaMention, bodyFormat: "v3" })]),
    );

    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "me-123",
                  workspaceId: "workspace-1",
                  channels: [],
                  dms: [],
                  refreshConversations,
                }}
              />
            }
          >
            <Route
              path="channel/:id"
              element={
                <>
                  <ChatMessageArea kind="channel" />
                  <CurrentPath />
                </>
              }
            />
            <Route path="dm/:id" element={<CurrentPath />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    await userEvent.click(await screen.findByRole("button", { name: "Abrir conversa com Ana" }));

    await waitFor(() => expect(mockGetOrCreateDirectDM).toHaveBeenCalledTimes(1));
    expect(mockGetOrCreateDirectDM).toHaveBeenCalledWith(anaId, expect.any(AbortSignal));
    await waitFor(() => expect(refreshConversations).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId("current-path")).toHaveTextContent("/chat/dm/dm-ana");
  });

  it("keyboard activation opens a DM", async () => {
    const user = userEvent.setup();
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ bodyText: anaMention, bodyFormat: "v3" })]),
    );
    renderChannelAreaForUser("me-123");

    const mention = await screen.findByRole("button", { name: "Abrir conversa com Ana" });
    mention.focus();
    await user.keyboard("{Enter}");

    await waitFor(() =>
      expect(mockGetOrCreateDirectDM).toHaveBeenCalledWith(anaId, expect.any(AbortSignal)),
    );
  });

  it("does not offer a DM action for a mention of the reader themself", async () => {
    // The sender is the reader too, so MessageMeta's own sender-name DM
    // action does not render — this isolates the assertion to the mention.
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          senderId: "me-123",
          bodyText: `Oi @[Você](mention:user:me-123)`,
          bodyFormat: "v3",
        }),
      ]),
    );
    renderChannelAreaForUser("me-123");

    await screen.findByTestId("chat-msg-bubble");
    expect(screen.queryByRole("button", { name: /Abrir conversa/ })).not.toBeInTheDocument();
    expect(mockGetOrCreateDirectDM).not.toHaveBeenCalled();
  });

  it("does not offer a DM action for an @all mention", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          senderId: "me-123",
          bodyText: "Oi @[all](mention:all:00000000-0000-0000-0000-000000000000)",
          bodyFormat: "v3",
        }),
      ]),
    );
    renderChannelAreaForUser("me-123");

    await screen.findByTestId("chat-msg-bubble");
    expect(screen.queryByRole("button", { name: /Abrir conversa/ })).not.toBeInTheDocument();
    expect(mockGetOrCreateDirectDM).not.toHaveBeenCalled();
  });

  it("shares pending/error state with the author-DM action for the same recipient", async () => {
    let resolveOpen!: (value: { conversationId: string; created: boolean }) => void;
    mockGetOrCreateDirectDM.mockReturnValue(
      new Promise((resolve) => {
        resolveOpen = resolve;
      }),
    );
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          senderId: anaId,
          senderDisplayName: "Ana",
          bodyText: anaMention,
          bodyFormat: "v3",
        }),
      ]),
    );
    renderChannelAreaForUser("me-123");

    // The sender-name action (MessageMeta) and the clicked mention (message
    // body) both carry the accessible name "Abrir conversa com Ana" — they
    // are two different affordances for the same recipient id.
    await screen.findByTestId("chat-msg-sender");
    const [senderButton, mention] = screen.getAllByRole("button", {
      name: "Abrir conversa com Ana",
    });
    fireEvent.click(mention);

    expect(mockGetOrCreateDirectDM).toHaveBeenCalledTimes(1);
    expect(mention).toHaveAttribute("aria-busy", "true");
    // Same recipient id, so the sender-name action is disabled too — one
    // in-flight request per recipient, not per click origin
    // (useAuthorDM.resolveRecipientDM is shared by both callers).
    expect(senderButton).toBeDisabled();

    await act(async () => {
      resolveOpen({ conversationId: "dm-ana", created: true });
    });
  });

  it("shows the unavailable-recipient message when the mentioned user can no longer be DMed (issue #795 §9)", async () => {
    mockGetOrCreateDirectDM.mockRejectedValue(
      new ApiRequestError(404, "not_found", "user not available"),
    );
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ bodyText: anaMention, bodyFormat: "v3" })]),
    );
    renderChannelAreaForUser("me-123");

    await userEvent.click(await screen.findByRole("button", { name: "Abrir conversa com Ana" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Esta pessoa não está mais disponível para conversa direta.",
    );
    // The timeline the mention lives in stays intact and the mention stays
    // clickable — a removed recipient never breaks the conversation on screen.
    expect(screen.getByText("@Ana")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Abrir conversa com Ana" })).toBeEnabled();
  });
});

// ── Header and composer use resolved display name ─────────────────────────────

describe("ChatMessageArea — resolved display name", () => {
  it("channel header shows display_name from context instead of raw UUID", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);

    render(
      <MemoryRouter initialEntries={["/chat/channel/ch-uuid-001"]}>
        <Routes>
          <Route
            path="/chat/channel"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "",
                  workspaceId: "workspace-1",
                  channels: [{ id: "ch-uuid-001", name: "geral", type: "public", canWrite: true }],
                  dms: [],
                }}
              />
            }
          >
            <Route path=":id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    const header = await screen.findByTestId("chat-msg-header");
    expect(header).toHaveTextContent("geral");
    expect(header).not.toHaveTextContent("ch-uuid-001");
  });

  it("composer placeholder uses resolved channel display_name", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);

    render(
      <MemoryRouter initialEntries={["/chat/channel/ch-uuid-001"]}>
        <Routes>
          <Route
            path="/chat/channel"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "",
                  workspaceId: "workspace-1",
                  channels: [{ id: "ch-uuid-001", name: "geral", type: "public", canWrite: true }],
                  dms: [],
                }}
              />
            }
          >
            <Route path=":id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    const input = await screen.findByTestId("chat-composer-input");
    expect(input).toHaveAttribute("aria-label", "Mensagem para #geral…");
  });

  // Issue #475: a channel absent from the sidebar payload used to fall back to
  // showing its raw route id as the header title — exactly what a non-member's
  // target looks like. It must never leak that id, even while status is still
  // "loading"/"ready" and unrelated to the dedicated access-denied state.
  it("never falls back to the raw targetId when the channel is not in context", async () => {
    mockFetchChannelMessages.mockResolvedValue(emptyPage);
    renderChannelArea("ch-not-in-sidebar");

    const header = await screen.findByTestId("chat-msg-header");
    expect(header).not.toHaveTextContent("ch-not-in-sidebar");
  });
});

// ── WS realtime scroll behavior ───────────────────────────────────────────────
//
// ws_append (from WS message.created events) must NOT call scrollIntoView when
// the user is reading history (not near the bottom), but SHOULD call it when
// the user is already near the bottom.
//
// useChatWebSocket is overridden per-test to capture the onMessageCreated
// callback — this is NOT a no-op mock; it exercises the real callback path.

describe("ChatMessageArea — WS message scroll behavior", () => {
  let capturedOnMessageCreated: ((evt: WSMessageCreatedEvent) => void) | null = null;

  beforeEach(() => {
    capturedOnMessageCreated = null;
    // Override to capture the onMessageCreated callback instead of dropping it.
    vi.mocked(useChatWebSocket).mockImplementation(
      ({
        onMessageCreated,
      }: {
        kind: string;
        targetId: string;
        onMessageCreated: (evt: WSMessageCreatedEvent) => void;
      }) => {
        capturedOnMessageCreated = onMessageCreated;
        return {
          toggleReaction: wsMockState.toggleReaction,
          sendTyping: wsMockState.sendTyping,
          connectionStatus: "connected",
        };
      },
    );
  });

  afterEach(() => {
    // Restore to the default no-op so other test suites are not affected.
    vi.mocked(useChatWebSocket).mockImplementation(() => ({
      toggleReaction: wsMockState.toggleReaction,
      sendTyping: wsMockState.sendTyping,
      connectionStatus: "connected",
    }));
  });

  it("does NOT call scrollIntoView when user is reading history (not near bottom)", async () => {
    // Provide an initial message so MessageList renders (it only renders when
    // messages.length > 0, which exposes the role="log" list element).
    const initialMsg = makeMessage({ id: "msg-initial", bodyText: "Initial message" });
    const wsMsg = makeMessage({ id: "msg-ws-hist", bodyText: "WS history message" });
    mockFetchChannelMessages.mockResolvedValue({ messages: [initialMsg], nextCursor: "" });
    vi.mocked(chatApi.fetchChannelMessage).mockResolvedValue(wsMsg);

    renderChannelArea("geral");
    // Wait for MessageList to render with the initial message.
    await waitFor(() => expect(screen.getByText("Initial message")).toBeInTheDocument());

    // Get the scrollable list element.
    const list = screen.getByRole("log");

    // Simulate user scrolled far up: scrollHeight=1000, clientHeight=400, scrollTop=0
    // → distance from bottom = 1000 - 0 - 400 = 600 > 150 → not near bottom.
    settleListLayout(list, 1000, 400);
    userScrollTo(list, 0);

    // Clear any scrollIntoView calls from the initial load.
    const scrollMock = window.Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    scrollMock.mockClear();

    // Simulate a WS message.created event.
    expect(capturedOnMessageCreated).not.toBeNull();
    await act(async () => {
      capturedOnMessageCreated?.({
        type: "message.created",
        event_id: "evt-1",
        created_at: new Date().toISOString(),
        workspace_id: "ws-1",
        target_type: "channel",
        target_id: "geral",
        message_id: "msg-ws-hist",
      });
    });

    // Message appears in the list.
    await waitFor(() => expect(screen.getByText("WS history message")).toBeInTheDocument());

    // scrollIntoView must NOT be called — user is reading history.
    expect(scrollMock).not.toHaveBeenCalled();
  });

  it("calls scrollIntoView when user is near bottom", async () => {
    const initialMsg = makeMessage({ id: "msg-initial-bot", bodyText: "Initial bot message" });
    const wsMsg = makeMessage({ id: "msg-ws-bot", bodyText: "Near bottom message" });
    mockFetchChannelMessages.mockResolvedValue({ messages: [initialMsg], nextCursor: "" });
    vi.mocked(chatApi.fetchChannelMessage).mockResolvedValue(wsMsg);

    renderChannelArea("geral");
    await waitFor(() => expect(screen.getByText("Initial bot message")).toBeInTheDocument());

    const list = screen.getByRole("log");
    // Simulate near-bottom scroll: scrollHeight=500, clientHeight=400, scrollTop=99
    // → distance from bottom = 500 - 99 - 400 = 1 ≤ 150 → near bottom.
    settleListLayout(list, 500, 400);
    userScrollTo(list, 99);

    const scrollMock = window.Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    scrollMock.mockClear();

    expect(capturedOnMessageCreated).not.toBeNull();
    await act(async () => {
      capturedOnMessageCreated?.({
        type: "message.created",
        event_id: "evt-1",
        created_at: new Date().toISOString(),
        workspace_id: "ws-1",
        target_type: "channel",
        target_id: "geral",
        message_id: "msg-ws-bot",
      });
    });

    // Message appears.
    await waitFor(() => expect(screen.getByText("Near bottom message")).toBeInTheDocument());

    // scrollIntoView SHOULD be called — user is near the bottom.
    await waitFor(() => expect(scrollMock).toHaveBeenCalledTimes(1));
  });
});

// ── #492: scroll navigation & read-state separation ──────────────────────────
//
// bottomSentinelCallback() locates the IntersectionObserver instance observing
// the bottom sentinel (data-testid="chat-bottom-sentinel") specifically, so
// these tests never depend on construction order relative to the top
// (loadMore) sentinel, which infinite-scroll's own MockIO already owns.

describe("ChatMessageArea — #492 scroll navigation & read-state", () => {
  interface IOInstance {
    element: Element;
    callback: IntersectionObserverCallback;
  }
  let ioInstances: IOInstance[] = [];
  let capturedOnMessageCreatedForBadge: ((evt: WSMessageCreatedEvent) => void) | null = null;

  beforeEach(() => {
    ioInstances = [];
    capturedOnMessageCreatedForBadge = null;
    class MultiMockIO {
      #callback: IntersectionObserverCallback;
      constructor(cb: IntersectionObserverCallback) {
        this.#callback = cb;
      }
      observe = vi.fn((el: Element) => {
        ioInstances.push({ element: el, callback: this.#callback });
      });
      disconnect = vi.fn();
      unobserve = vi.fn();
    }
    vi.stubGlobal("IntersectionObserver", MultiMockIO);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // #1082: the page-attention spies a read-cursor test installs (see attended()).
  const attention: { mockRestore: () => void }[] = [];
  afterEach(() => {
    for (const spy of attention.splice(0)) spy.mockRestore();
  });
  // A test that leaves the reader in history persists that anchor when it
  // unmounts — after every afterEach here — so the next test opening the same
  // conversation starts from a clean slate instead.
  beforeEach(() => {
    sessionStorage.clear();
  });

  function bottomSentinelCallback(): IntersectionObserverCallback {
    const sentinel = screen.getByTestId("chat-bottom-sentinel");
    const instance = ioInstances.find((i) => i.element === sentinel);
    if (!instance) throw new Error("bottom sentinel IntersectionObserver not registered yet");
    return instance.callback;
  }

  function fireBottomSentinel(isIntersecting: boolean) {
    act(() => {
      bottomSentinelCallback()([{ isIntersecting } as IntersectionObserverEntry], {
        disconnect: vi.fn(),
      } as unknown as IntersectionObserver);
    });
  }

  function scrollAwayFromBottom(list: HTMLElement) {
    settleListLayout(list, 1000, 400);
    userScrollTo(list, 0);
  }

  function scrollBackToBottom(list: HTMLElement) {
    settleListLayout(list, 1000, 400);
    userScrollTo(list, 900);
  }

  function renderWithContext(
    channelId: string,
    ctx: Partial<ChatOutletContext> & { currentUserId: string },
  ) {
    return render(
      <MemoryRouter initialEntries={[`/chat/channel/${channelId}`]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{ channels: [], dms: [], workspaceId: "workspace-1", ...ctx }}
              />
            }
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
  }

  // #1082 seventh round: a direct link can mount the timeline before the
  // sidebar has loaded. The opening position needs the conversation's unread
  // count, so the timeline waits for it instead of settling on a guessed 0 —
  // which opened such a conversation at the tail, with no "Novas mensagens".
  it("waits for the sidebar before deciding where a conversation opens", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({ id: "m1", senderId: "other-1", bodyText: "Lida 1" }),
        makeMessage({ id: "m2", senderId: "other-1", bodyText: "Não lida 1" }),
        makeMessage({ id: "m3", senderId: "other-1", bodyText: "Não lida 2" }),
      ]),
    );
    const tree = (
      ctx: Partial<ChatOutletContext> & Pick<ChatOutletContext, "currentUserId" | "channels">,
    ) => (
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat"
            element={<ParentWithContext ctx={{ dms: [], workspaceId: "workspace-1", ...ctx }} />}
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>
    );
    // The sidebar is still loading: no user, no rows, and the shell says so.
    const { rerender } = render(tree({ currentUserId: "", channels: [], sidebarLoading: true }));
    await waitFor(() => expect(mockFetchChannelMessages).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.getByRole("status", { name: "Carregando mensagens" })).toBeInTheDocument();
    expect(screen.queryByText("Não lida 1")).not.toBeInTheDocument();

    // The sidebar arrives: two unread.
    rerender(
      tree({
        currentUserId: "me-123",
        channels: [{ id: "geral", name: "Geral", type: "public", canWrite: true, unreadCount: 2 }],
      }),
    );
    await screen.findByText("Não lida 1");
    expect(screen.getByRole("separator", { name: "Novas mensagens" })).toBeInTheDocument();
  });

  it("opens directly at the bottom, without smooth scroll, when there is no unread", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "m1", bodyText: "Última mensagem" })]),
    );

    renderWithContext("geral", {
      currentUserId: "me-123",
      workspaceId: "workspace-1",
      channels: [{ id: "geral", name: "Geral", type: "public", canWrite: true, unreadCount: 0 }],
    });

    await waitFor(() => expect(screen.getByText("Última mensagem")).toBeInTheDocument());

    // #880: opening at the end is a navigation like any other, driven to the
    // tail by the navigator — and, like #492 always required, never animated
    // and never flashing the control on the way there.
    const scrollMock = window.Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    expect(scrollMock).not.toHaveBeenCalledWith(expect.objectContaining({ behavior: "smooth" }));
    expect(screen.queryByRole("button", { name: /Ir para o final/ })).not.toBeInTheDocument();
  });

  it("opens directly at the first unread message with a 'Novas mensagens' separator when unreadCount > 0", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({ id: "m1", senderId: "other-1", bodyText: "Lida 1" }),
        makeMessage({ id: "m2", senderId: "other-1", bodyText: "Não lida 1" }),
        makeMessage({ id: "m3", senderId: "other-1", bodyText: "Não lida 2" }),
      ]),
    );

    renderWithContext("geral", {
      currentUserId: "me-123",
      workspaceId: "workspace-1",
      channels: [{ id: "geral", name: "Geral", type: "public", canWrite: true, unreadCount: 2 }],
    });

    await waitFor(() => expect(screen.getByText("Não lida 1")).toBeInTheDocument());

    const separator = screen.getByRole("separator", { name: "Novas mensagens" });
    expect(separator).toBeInTheDocument();
    // The separator sits immediately before the first unread message ("Não
    // lida 1", the earliest of the last 2 eligible messages) — not before the
    // already-read one.
    const listContent = screen.getByRole("log").querySelector(".chat-msg-area__list-content")!;
    const listItems = Array.from(listContent.children);
    const separatorIndex = listItems.indexOf(separator);
    const firstUnreadIndex = listItems.findIndex((el) => el.textContent?.includes("Não lida 1"));
    expect(separatorIndex).toBeGreaterThan(-1);
    expect(separatorIndex).toBeLessThan(firstUnreadIndex);

    const scrollMock = window.Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    expect(scrollMock).not.toHaveBeenCalledWith(expect.objectContaining({ behavior: "smooth" }));
  });

  // ── #1082: read state follows what was seen, not the tail ────────────────

  const minute = (n: number) => `2026-07-15T10:${String(n).padStart(2, "0")}:00.000Z`;
  const fromOther = (n: number, overrides: Partial<Message> = {}) =>
    makeMessage({
      id: `m${n}`,
      senderId: "other-1",
      bodyText: `Mensagem ${n}`,
      createdAt: minute(n),
      ...overrides,
    });

  /**
   * The boxes a browser would report: the list spans 0..400, and each listed
   * message row sits where the test says. Anything else falls back to the
   * suite's default layout.
   */
  function layOutRows(rows: Record<string, [top: number, bottom: number]>) {
    layoutSpy.mockImplementation(function (this: Element) {
      if (this.classList.contains("chat-msg-area__list")) {
        return domRect({ top: 0, bottom: 400, right: 1024, width: 1024, height: 400 });
      }
      const box = rows[this.getAttribute("data-message-id") ?? ""];
      if (box) {
        return domRect({
          top: box[0],
          bottom: box[1],
          right: 400,
          width: 400,
          height: box[1] - box[0],
        });
      }
      return layoutRect.call(this);
    });
  }

  function attended(visibility: DocumentVisibilityState = "visible", focused = true) {
    attention.push(
      vi.spyOn(document, "visibilityState", "get").mockReturnValue(visibility),
      vi.spyOn(document, "hasFocus").mockReturnValue(focused),
    );
  }

  const readProgressSpy = () => vi.fn<(target: ReadTarget, progress: ReadProgress) => void>();

  function openWithUnread(reportReadProgress: ReturnType<typeof readProgressSpy>, unreadCount = 4) {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([fromOther(1), fromOther(2), fromOther(3), fromOther(4), fromOther(5)]),
    );
    return renderWithContext("geral", {
      currentUserId: "me-123",
      workspaceId: "workspace-1",
      channels: [{ id: "geral", name: "Geral", type: "public", canWrite: true, unreadCount }],
      reportReadProgress,
    });
  }

  it("does not report any reading just from opening a conversation with unread", async () => {
    attended();
    const reportReadProgress = readProgressSpy();
    openWithUnread(reportReadProgress);

    await screen.findByText("Mensagem 2");
    // Nothing has a box on screen yet: nothing was seen.
    expect(reportReadProgress).not.toHaveBeenCalled();
  });

  it("advances the cursor to the latest row actually seen, long before the tail", async () => {
    attended();
    const reportReadProgress = readProgressSpy();
    openWithUnread(reportReadProgress);
    await screen.findByText("Mensagem 2");

    // m2 and m3 are on screen; m4 is mounted but below the fold, m5 further.
    layOutRows({ m1: [-60, -20], m2: [100, 140], m3: [200, 240], m4: [420, 460], m5: [480, 520] });
    fireEvent.scroll(screen.getByRole("log"));

    await waitFor(() =>
      expect(reportReadProgress).toHaveBeenLastCalledWith(
        { kind: "channel", targetId: "geral" },
        expect.objectContaining({
          readThrough: expect.objectContaining({ id: "m3" }),
        }),
      ),
    );

    // Further down: the cursor keeps advancing with each row seen.
    layOutRows({ m3: [-60, -20], m4: [100, 140], m5: [200, 240] });
    fireEvent.scroll(screen.getByRole("log"));
    await waitFor(() =>
      expect(reportReadProgress).toHaveBeenLastCalledWith(
        { kind: "channel", targetId: "geral" },
        expect.objectContaining({
          readThrough: expect.objectContaining({ id: "m5" }),
        }),
      ),
    );

    // Back up into history: reading never goes backwards.
    const reports = reportReadProgress.mock.calls.length;
    layOutRows({ m1: [100, 140], m2: [200, 240] });
    fireEvent.scroll(screen.getByRole("log"));
    expect(reportReadProgress).toHaveBeenCalledTimes(reports);
  });

  it("reads nothing while the tab is hidden, and catches up when it becomes visible", async () => {
    attended("hidden");
    const reportReadProgress = readProgressSpy();
    openWithUnread(reportReadProgress);
    await screen.findByText("Mensagem 2");
    layOutRows({ m2: [100, 140], m3: [200, 240] });
    fireEvent.scroll(screen.getByRole("log"));
    expect(reportReadProgress).not.toHaveBeenCalled();

    attended("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(reportReadProgress).toHaveBeenLastCalledWith(
      { kind: "channel", targetId: "geral" },
      { readThrough: expect.objectContaining({ id: "m3" }) },
    );
  });

  it("reads nothing while the window has no focus, and catches up when it regains it", async () => {
    attended("visible", false);
    const reportReadProgress = readProgressSpy();
    openWithUnread(reportReadProgress);
    await screen.findByText("Mensagem 2");
    layOutRows({ m2: [100, 140] });
    fireEvent.scroll(screen.getByRole("log"));
    expect(reportReadProgress).not.toHaveBeenCalled();

    attended("visible", true);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    expect(reportReadProgress).toHaveBeenLastCalledWith(
      { kind: "channel", targetId: "geral" },
      { readThrough: expect.objectContaining({ id: "m2" }) },
    );
  });

  it("does not let the reader's own message carry the cursor past unseen messages", async () => {
    attended();
    const reportReadProgress = readProgressSpy();
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        fromOther(1),
        fromOther(2),
        fromOther(3),
        fromOther(4, { senderId: "me-123", bodyText: "Minha resposta" }),
      ]),
    );
    renderWithContext("geral", {
      currentUserId: "me-123",
      workspaceId: "workspace-1",
      channels: [{ id: "geral", name: "Geral", type: "public", canWrite: true, unreadCount: 2 }],
      reportReadProgress,
    });
    await screen.findByText("Minha resposta");

    // Only the own message is on screen; m2 and m3 are not.
    layOutRows({ m2: [-200, -160], m3: [-120, -80], m4: [100, 140] });
    fireEvent.scroll(screen.getByRole("log"));

    expect(reportReadProgress).not.toHaveBeenCalled();
  });

  it("does not take the tail sentinel alone as reading", async () => {
    attended();
    const reportReadProgress = readProgressSpy();
    openWithUnread(reportReadProgress, 1);
    await screen.findByText("Mensagem 5");

    // The tail is confirmed, but no row has been exposed by the rule.
    fireBottomSentinel(true);

    expect(reportReadProgress).not.toHaveBeenCalled();
  });

  // Finding 9 (#1082 review): a rendered conversation event has a box, and is
  // read by it — the tail has nothing to do with it.
  it("reads a conversation event on screen by its own geometry, nowhere near the tail", async () => {
    attended();
    const reportReadProgress = readProgressSpy();
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        fromOther(1),
        fromOther(2),
        fromOther(3, {
          kind: "system",
          eventType: "conversation_renamed",
          eventPayload: { oldName: "a", newName: "b" },
          bodyText: "",
        }),
        fromOther(4),
      ]),
    );
    renderWithContext("geral", {
      currentUserId: "me-123",
      workspaceId: "workspace-1",
      channels: [{ id: "geral", name: "Geral", type: "public", canWrite: true, unreadCount: 3 }],
      reportReadProgress,
    });
    await screen.findByText("Mensagem 2");

    // The event row is on screen; m4 is below the fold. No sentinel fires.
    layOutRows({ m2: [100, 140], m3: [200, 230], m4: [450, 490] });
    fireEvent.scroll(screen.getByRole("log"));

    expect(reportReadProgress).toHaveBeenLastCalledWith(
      { kind: "channel", targetId: "geral" },
      { readThrough: expect.objectContaining({ id: "m3" }) },
    );
  });

  // R6 (#1082 third review): an event is read only by its own exposure. One
  // this build has no copy for still draws a row, and a neighbour's exposure —
  // even the reader's own message right after it — does not read it.
  it("does not read an event by adjacency, even one this build has no copy for", async () => {
    attended();
    const reportReadProgress = readProgressSpy();
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        fromOther(1),
        fromOther(2),
        fromOther(3, {
          kind: "system",
          eventType: "conversation_from_the_future" as Message["eventType"],
          bodyText: "",
        }),
        fromOther(4, { senderId: "me-123", bodyText: "Minha resposta" }),
      ]),
    );
    renderWithContext("geral", {
      currentUserId: "me-123",
      workspaceId: "workspace-1",
      channels: [{ id: "geral", name: "Geral", type: "public", canWrite: true, unreadCount: 2 }],
      reportReadProgress,
    });
    await screen.findByText("Minha resposta");
    expect(screen.getByRole("log").querySelector('[data-message-id="m3"]')).not.toBeNull();

    // m2 and the own m4 are on screen; the event between them is not.
    layOutRows({ m2: [100, 140], m3: [-60, -40], m4: [200, 240] });
    fireEvent.scroll(screen.getByRole("log"));
    expect(reportReadProgress).toHaveBeenLastCalledWith(
      { kind: "channel", targetId: "geral" },
      { readThrough: expect.objectContaining({ id: "m2" }) },
    );

    layOutRows({ m2: [100, 140], m3: [160, 180], m4: [200, 240] });
    fireEvent.scroll(screen.getByRole("log"));
    expect(reportReadProgress).toHaveBeenLastCalledWith(
      { kind: "channel", targetId: "geral" },
      { readThrough: expect.objectContaining({ id: "m3" }) },
    );
  });

  it("does not re-raise the badge when a row it already read grows", async () => {
    attended();
    const reportReadProgress = readProgressSpy();
    openWithUnread(reportReadProgress);
    await screen.findByText("Mensagem 2");
    layOutRows({ m2: [100, 140], m3: [200, 240], m4: [420, 460] });
    fireEvent.scroll(screen.getByRole("log"));
    await waitFor(() =>
      expect(reportReadProgress).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({
          readThrough: expect.objectContaining({ id: "m3" }),
        }),
      ),
    );
    const reports = reportReadProgress.mock.calls.length;

    // An image in m3 finishes loading: it grows and pushes m3's top out of view.
    layOutRows({ m2: [-300, -260], m3: [-200, 380], m4: [420, 460] });
    fireEvent.scroll(screen.getByRole("log"));

    // Nothing was un-read, and nothing new was claimed.
    expect(reportReadProgress).toHaveBeenCalledTimes(reports);
  });

  it("does not move the cursor back for a deep link into read history", async () => {
    attended();
    const reportReadProgress = readProgressSpy();
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([fromOther(1), fromOther(2), fromOther(3), fromOther(4), fromOther(5)]),
    );
    renderWithContext("geral?message=m1", {
      currentUserId: "me-123",
      workspaceId: "workspace-1",
      channels: [{ id: "geral", name: "Geral", type: "public", canWrite: true, unreadCount: 0 }],
      reportReadProgress,
    });
    await screen.findByText("Mensagem 1");

    layOutRows({ m1: [100, 140], m2: [200, 240] });
    fireEvent.scroll(screen.getByRole("log"));

    expect(reportReadProgress).not.toHaveBeenCalled();
  });

  // #1219: what is after the linked message stays unread until it is seen too.
  it("reads nothing past a deep-linked old message while unread ones wait below", async () => {
    attended();
    const reportReadProgress = readProgressSpy();
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([fromOther(1), fromOther(2), fromOther(3), fromOther(4), fromOther(5)]),
    );
    renderWithContext("geral?message=m1", {
      currentUserId: "me-123",
      workspaceId: "workspace-1",
      channels: [{ id: "geral", name: "Geral", type: "public", canWrite: true, unreadCount: 2 }],
      reportReadProgress,
    });
    await screen.findByText("Mensagem 1");

    // m4 and m5 are the unread ones: mounted, below the fold.
    layOutRows({ m1: [100, 140], m2: [200, 240], m4: [420, 460], m5: [480, 520] });
    fireEvent.scroll(screen.getByRole("log"));

    expect(reportReadProgress).not.toHaveBeenCalled();
  });

  // #1219: a callback of the timeline that was left reads nothing, for either
  // conversation.
  it("ignores the previous timeline's scroll and focus after a conversation switch", async () => {
    attended();
    const reportReadProgress = readProgressSpy();
    mockFetchChannelMessages.mockImplementation((id: string) =>
      Promise.resolve(
        messagePage(
          id === "geral"
            ? [fromOther(1), fromOther(2), fromOther(3)]
            : [fromOther(7), fromOther(8), fromOther(9)],
        ),
      ),
    );
    const channel = (id: string) => ({
      id,
      name: id,
      type: "public" as const,
      canWrite: true,
      unreadCount: 2,
    });
    const ctx = {
      currentUserId: "me-123",
      workspaceId: "workspace-1",
      channels: [channel("geral"), channel("outro")],
      dms: [],
      reportReadProgress,
    };
    function Switchable() {
      const navigate = useNavigate();
      return (
        <>
          <button onClick={() => navigate("/chat/channel/outro")}>Trocar</button>
          <ParentWithContext ctx={ctx} />
        </>
      );
    }
    render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route path="/chat" element={<Switchable />}>
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText("Mensagem 2");
    const previousList = screen.getByRole("log");

    fireEvent.click(screen.getByRole("button", { name: "Trocar" }));
    await screen.findByText("Mensagem 8");

    // m3 would be exposed in the old timeline; m8 is in the new one.
    layOutRows({ m3: [100, 140], m8: [420, 460] });
    fireEvent.scroll(previousList);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(reportReadProgress).not.toHaveBeenCalled();

    layOutRows({ m3: [100, 140], m8: [200, 240] });
    fireEvent.scroll(screen.getByRole("log"));
    expect(reportReadProgress.mock.calls).toEqual([
      [
        { kind: "channel", targetId: "outro" },
        { readThrough: expect.objectContaining({ id: "m8" }) },
      ],
    ]);
  });

  it("advances to a deep-linked newer message only once it is actually seen", async () => {
    attended();
    const reportReadProgress = readProgressSpy();
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([fromOther(1), fromOther(2), fromOther(3), fromOther(4), fromOther(5)]),
    );
    renderWithContext("geral?message=m5", {
      currentUserId: "me-123",
      workspaceId: "workspace-1",
      channels: [{ id: "geral", name: "Geral", type: "public", canWrite: true, unreadCount: 3 }],
      reportReadProgress,
    });
    await screen.findByText("Mensagem 5");
    // Loaded and mounted, but nothing exposed yet: the jump alone reads nothing.
    fireEvent.scroll(screen.getByRole("log"));
    expect(reportReadProgress).not.toHaveBeenCalled();

    layOutRows({ m5: [180, 220] });
    fireEvent.scroll(screen.getByRole("log"));

    expect(reportReadProgress).toHaveBeenLastCalledWith(
      { kind: "channel", targetId: "geral" },
      { readThrough: expect.objectContaining({ id: "m5" }) },
    );
  });

  // #1082 sixth review (H3), through the real loader: since #1088 a deep link
  // pages back through contiguous history until it reaches the message. What
  // the timeline holds is still no evidence about the server's count.
  it("reports a deep-linked read reached by paging back, which the sidebar does not take off its base", async () => {
    attended();
    const reportReadProgress = readProgressSpy();
    // The base counted m3, m4 and m5 past m2. The recent page holds m4 and m5;
    // the next one back brings m3, with more history still behind it.
    mockFetchChannelMessages.mockImplementation((_id: string, cursor?: string) =>
      Promise.resolve(
        cursor === "cursor-older"
          ? { messages: [fromOther(3)], nextCursor: "cursor-oldest" }
          : { messages: [fromOther(4), fromOther(5)], nextCursor: "cursor-older" },
      ),
    );
    const base = { unreadCount: 3, readThrough: { id: "m2", createdAt: minute(2) } };
    renderWithContext("geral?message=m3", {
      currentUserId: "me-123",
      workspaceId: "workspace-1",
      channels: [
        {
          id: "geral",
          name: "Geral",
          type: "public",
          canWrite: true,
          unreadCount: 3,
          serverRead: { ...base, startedAt: 1, receivedAt: 2 },
        },
      ],
      reportReadProgress,
    });
    await screen.findByText("Mensagem 3");
    const held = [...screen.getByRole("log").querySelectorAll("[data-message-id]")].map((row) =>
      row.getAttribute("data-message-id"),
    );
    expect(held).toEqual(["m3", "m4", "m5"]);

    layOutRows({ m3: [180, 220] });
    fireEvent.scroll(screen.getByRole("log"));
    const progress = reportReadProgress.mock.lastCall![1];
    expect(progress).toEqual({ readThrough: expect.objectContaining({ id: "m3" }) });

    // The sidebar row on that base: the cursor moves (and goes to the writer),
    // the count stays the server's 3 until the server answers the write.
    let row = acceptServerRead({ id: "geral" } as ReadRow, base, { startedAt: 1, receivedAt: 2 });
    row = applyReadProgress(row, progress);
    expect(row).toMatchObject({
      unreadCount: 3,
      readThrough: expect.objectContaining({ id: "m3" }),
    });
  });

  /**
   * The list's scroll geometry, which jsdom never computes: every list element
   * reads these values, and writes to scrollTop land in them.
   */
  function stubListScroll(geometry: {
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
  }) {
    const isList = (el: Element) => el.classList.contains("chat-msg-area__list");
    for (const key of ["scrollHeight", "clientHeight"] as const) {
      Object.defineProperty(HTMLElement.prototype, key, {
        configurable: true,
        get(this: HTMLElement) {
          return isList(this) ? geometry[key] : 0;
        },
      });
    }
    Object.defineProperty(HTMLElement.prototype, "scrollTop", {
      configurable: true,
      get(this: HTMLElement) {
        return isList(this) ? geometry.scrollTop : 0;
      },
      set(this: HTMLElement, value: number) {
        if (isList(this)) geometry.scrollTop = value;
      },
    });
    return () => {
      for (const key of ["scrollHeight", "clientHeight", "scrollTop"]) {
        Reflect.deleteProperty(HTMLElement.prototype, key);
      }
    };
  }

  // Finding 7 (#1082 review): a deep link owns the scrollport until it lands.
  it("does not read the frames a deep link scrolls through before it lands", async () => {
    attended();
    const reportReadProgress = readProgressSpy();
    const geometry = { scrollTop: 0, scrollHeight: 2000, clientHeight: 400 };
    const restoreScroll = stubListScroll(geometry);
    try {
      // m3 is on screen where the timeline starts; m5, the link, is far below.
      layOutRows({ m3: [100, 140], m5: [1500, 1540] });
      mockFetchChannelMessages.mockResolvedValue(
        messagePage([fromOther(1), fromOther(2), fromOther(3), fromOther(4), fromOther(5)]),
      );
      renderWithContext("geral?message=m5", {
        currentUserId: "me-123",
        workspaceId: "workspace-1",
        channels: [{ id: "geral", name: "Geral", type: "public", canWrite: true, unreadCount: 3 }],
        reportReadProgress,
      });
      await screen.findByText("Mensagem 5");

      // Mid-trip: m3 is exposed, but nobody chose to look at it.
      fireEvent.scroll(screen.getByRole("log"));
      expect(reportReadProgress).not.toHaveBeenCalled();

      // Landed: m5 is centred where the jump sent it.
      geometry.scrollTop = 1320;
      layOutRows({ m3: [-1220, -1180], m5: [180, 220] });
      fireEvent.scroll(screen.getByRole("log"));

      expect(reportReadProgress).toHaveBeenLastCalledWith(
        { kind: "channel", targetId: "geral" },
        expect.objectContaining({
          readThrough: expect.objectContaining({ id: "m5" }),
        }),
      );
    } finally {
      restoreScroll();
    }
  });

  // Finding 6 (#1082 review): the timeline follows the server's later point.
  // #1223: from an event it comes ahead of the count, and is adopted just the same.
  it.each([
    ["an answer", false],
    ["an event, before its count", true],
  ])("adopts a later server read point from %s without writing it back", async (_name, event) => {
    attended();
    const reportReadProgress = readProgressSpy();
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([fromOther(1), fromOther(2), fromOther(3), fromOther(4), fromOther(5)]),
    );
    const tree = (serverReadThrough?: { id: string; createdAt: string }) => (
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{
                  currentUserId: "me-123",
                  workspaceId: "workspace-1",
                  dms: [],
                  channels: [
                    {
                      id: "geral",
                      name: "Geral",
                      type: "public",
                      canWrite: true,
                      unreadCount: serverReadThrough && !event ? 0 : 2,
                      serverRead: serverReadThrough && {
                        unreadCount: event ? 2 : 0,
                        readThrough: event ? { id: "m3", createdAt: minute(3) } : serverReadThrough,
                        startedAt: 1,
                        receivedAt: 2,
                      },
                      confirmed:
                        event && serverReadThrough
                          ? { unreadEpoch: 0, readThrough: serverReadThrough }
                          : undefined,
                    },
                  ],
                  reportReadProgress,
                }}
              />
            }
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>
    );
    const { rerender } = render(tree());
    await screen.findByText("Mensagem 2");
    scrollAwayFromBottom(screen.getByRole("log"));
    expect(await screen.findByRole("button", { name: /2 novas mensagens/ })).toBeInTheDocument();

    // Another device read everything: the sidebar row now says so.
    rerender(tree({ id: "m5", createdAt: minute(5) }));

    expect(
      await screen.findByRole("button", { name: "Ir para o final da conversa" }),
    ).toBeInTheDocument();
    // Adopted, not echoed: the server already holds that point.
    expect(reportReadProgress).not.toHaveBeenCalled();
  });

  it("shows the reader's progress on the control, not a count frozen at opening", async () => {
    attended();
    const reportReadProgress = readProgressSpy();
    openWithUnread(reportReadProgress);
    await screen.findByText("Mensagem 2");
    const list = screen.getByRole("log");

    layOutRows({ m2: [100, 140] });
    scrollAwayFromBottom(list);

    expect(await screen.findByRole("button", { name: /3 novas mensagens/ })).toBeInTheDocument();
  });

  it("shows the go-to-bottom button once the user scrolls away from the bottom threshold", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "m1", bodyText: "Msg" })]),
    );
    renderWithContext("geral", { currentUserId: "me-123" });
    await screen.findByText("Msg");

    expect(
      screen.queryByRole("button", { name: "Ir para o final da conversa" }),
    ).not.toBeInTheDocument();

    scrollAwayFromBottom(screen.getByRole("log"));

    expect(
      await screen.findByRole("button", { name: "Ir para o final da conversa" }),
    ).toBeInTheDocument();
  });

  it("hides the go-to-bottom button once the user manually scrolls back within the threshold", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "m1", bodyText: "Msg" })]),
    );
    renderWithContext("geral", { currentUserId: "me-123" });
    const list = await screen.findByRole("log");
    await screen.findByText("Msg");

    scrollAwayFromBottom(list);
    await screen.findByRole("button", { name: "Ir para o final da conversa" });

    scrollBackToBottom(list);

    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Ir para o final da conversa" }),
      ).not.toBeInTheDocument(),
    );
  });

  it("keeps the go-to-bottom button visible after restoring a history position left on a previous visit", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({ id: "m1", bodyText: "Antiga" }),
        makeMessage({ id: "m2", bodyText: "Mais antiga ainda" }),
      ]),
    );

    const { unmount } = renderWithContext("geral", { currentUserId: "me-123" });
    const list = await screen.findByRole("log");
    await screen.findByText("Antiga");
    scrollAwayFromBottom(list);
    await screen.findByRole("button", { name: "Ir para o final da conversa" });
    unmount();

    renderWithContext("geral", { currentUserId: "me-123" });
    await screen.findByText("Antiga");

    // Returning to a conversation left mid-history must not silently default
    // to the bottom — the button stays visible because the restored phase is
    // not AT_BOTTOM.
    expect(
      await screen.findByRole("button", { name: "Ir para o final da conversa" }),
    ).toBeInTheDocument();
  });

  it("does not end SCROLLING_TO_BOTTOM (hide the button) until the bottom sentinel actually confirms arrival", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "m1", bodyText: "Msg" })]),
    );
    renderWithContext("geral", { currentUserId: "me-123" });
    const list = await screen.findByRole("log");
    await screen.findByText("Msg");

    scrollAwayFromBottom(list);
    const button = await screen.findByRole("button", { name: "Ir para o final da conversa" });
    await userEvent.click(button);

    // A layout shift (e.g. an image finishing its load) can bounce the
    // sentinel through a non-intersecting state before the real arrival —
    // the button must survive that instead of disappearing early.
    fireBottomSentinel(false);
    expect(screen.getByRole("button", { name: "Ir para o final da conversa" })).toBeInTheDocument();

    fireBottomSentinel(true);
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Ir para o final da conversa" }),
      ).not.toBeInTheDocument(),
    );
  });

  it("uses instant positioning, never smooth, when prefers-reduced-motion is set", async () => {
    const matchMediaMock = vi.fn().mockReturnValue({
      matches: true,
      media: "(prefers-reduced-motion: reduce)",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("matchMedia", matchMediaMock);

    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "m1", bodyText: "Msg" })]),
    );
    renderWithContext("geral", { currentUserId: "me-123" });
    const list = await screen.findByRole("log");
    await screen.findByText("Msg");

    scrollAwayFromBottom(list);
    const button = await screen.findByRole("button", { name: "Ir para o final da conversa" });
    const animated = vi.fn();
    list.scrollTo = animated as unknown as typeof list.scrollTo;

    await userEvent.click(button);

    // Same destination, same retargeting, no animation: the reader arrives
    // at the end (scrollHeight 1000 − clientHeight 400) in one step.
    expect(list.scrollTop).toBe(600);
    expect(animated).not.toHaveBeenCalled();
  });

  it("animates a short trip to the end when motion is allowed", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "m1", bodyText: "Msg" })]),
    );
    renderWithContext("geral", { currentUserId: "me-123" });
    const list = await screen.findByRole("log");
    await screen.findByText("Msg");

    withClassicScrollbar(list);
    scrollAwayFromBottom(list);
    const button = await screen.findByRole("button", { name: "Ir para o final da conversa" });
    const animated = vi.fn();
    list.scrollTo = animated as unknown as typeof list.scrollTo;

    await userEvent.click(button);

    expect(animated).toHaveBeenCalledWith({ top: 600, behavior: "smooth" });
  });

  it("never animates across a whole conversation of loaded history", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "m1", bodyText: "Msg" })]),
    );
    renderWithContext("geral", { currentUserId: "me-123" });
    const list = await screen.findByRole("log");
    await screen.findByText("Msg");

    // #675: past MAX_SMOOTH_SCROLL_DISTANCE_PX an animation is a teleport
    // with extra steps, and one nothing can correct while it runs.
    settleListLayout(list, 40_000, 400);
    userScrollTo(list, 0);
    const button = await screen.findByRole("button", { name: "Ir para o final da conversa" });
    const animated = vi.fn();
    list.scrollTo = animated as unknown as typeof list.scrollTo;

    await userEvent.click(button);

    expect(list.scrollTop).toBe(39_600);
    expect(animated).not.toHaveBeenCalled();
  });

  it("hands the viewport back to a reader who scrolls during a trip to the end", async () => {
    const initialMsg = makeMessage({ id: "m1", bodyText: "Msg" });
    const wsMsg = makeMessage({ id: "m2", senderId: "other-1", bodyText: "Chegou depois" });
    mockFetchChannelMessages.mockResolvedValue(messagePage([initialMsg]));
    vi.mocked(chatApi.fetchChannelMessage).mockResolvedValue(wsMsg);
    vi.mocked(useChatWebSocket).mockImplementation(
      ({ onMessageCreated }: { onMessageCreated: (evt: WSMessageCreatedEvent) => void }) => {
        capturedOnMessageCreatedForBadge = onMessageCreated;
        return {
          toggleReaction: wsMockState.toggleReaction,
          sendTyping: wsMockState.sendTyping,
          connectionStatus: "connected",
        };
      },
    );

    renderWithContext("geral", { currentUserId: "me-123" });
    const list = await screen.findByRole("log");
    await screen.findByText("Msg");
    withClassicScrollbar(list);
    scrollAwayFromBottom(list);

    // A short trip, so it animates — and the animation never moves here, which
    // is a trip still in flight when the reader reaches for the wheel.
    const animated = vi.fn();
    list.scrollTo = animated as unknown as typeof list.scrollTo;
    await userEvent.click(
      await screen.findByRole("button", { name: "Ir para o final da conversa" }),
    );
    expect(animated).toHaveBeenCalledTimes(1);

    fireEvent.wheel(list);

    // The trip is over and the reader is where they are: up in the history. A
    // message arriving now is unread for them, and nothing moves to show it.
    await act(async () => {
      capturedOnMessageCreatedForBadge?.({
        type: "message.created",
        event_id: "evt-cancel",
        created_at: new Date().toISOString(),
        workspace_id: "ws-1",
        target_type: "channel",
        target_id: "geral",
        message_id: "m2",
      });
    });
    await waitFor(() => expect(screen.getByText("Chegou depois")).toBeInTheDocument());
    expect(
      await screen.findByRole("button", { name: "Ir para o final da conversa, 1 novas mensagens" }),
    ).toBeInTheDocument();

    // And a later reflow is not mistaken for the old trip still being alive.
    Object.defineProperty(list, "scrollHeight", { configurable: true, value: 1400 });
    act(() => flushResizeObservers());
    expect(list.scrollTop).toBe(0);
    expect(animated).toHaveBeenCalledTimes(1);
  });

  it("keeps a reader who dragged the scrollbar out of a trip to the end", async () => {
    const initialMsg = makeMessage({ id: "m1", bodyText: "Msg" });
    const wsMsg = makeMessage({ id: "m2", senderId: "other-1", bodyText: "Chegou depois" });
    mockFetchChannelMessages.mockResolvedValue(messagePage([initialMsg]));
    vi.mocked(chatApi.fetchChannelMessage).mockResolvedValue(wsMsg);
    vi.mocked(useChatWebSocket).mockImplementation(
      ({ onMessageCreated }: { onMessageCreated: (evt: WSMessageCreatedEvent) => void }) => {
        capturedOnMessageCreatedForBadge = onMessageCreated;
        return {
          toggleReaction: wsMockState.toggleReaction,
          sendTyping: wsMockState.sendTyping,
          connectionStatus: "connected",
        };
      },
    );

    renderWithContext("geral", { currentUserId: "me-123" });
    const list = await screen.findByRole("log");
    await screen.findByText("Msg");
    withClassicScrollbar(list);
    scrollAwayFromBottom(list);

    const animated = vi.fn();
    list.scrollTo = animated as unknown as typeof list.scrollTo;
    await userEvent.click(
      await screen.findByRole("button", { name: "Ir para o final da conversa" }),
    );
    expect(animated).toHaveBeenCalledTimes(1);

    // The reader grabs the scrollbar while the trip is still travelling: the
    // pointer lands past the content box, where nothing else can be.
    const drag = new Event("pointerdown", { bubbles: true });
    Object.defineProperty(drag, "offsetX", { value: 406 });
    act(() => {
      list.dispatchEvent(drag);
    });
    userScrollTo(list, 100);

    // A message arriving now is unread, and the viewport is theirs.
    await act(async () => {
      capturedOnMessageCreatedForBadge?.({
        type: "message.created",
        event_id: "evt-drag",
        created_at: new Date().toISOString(),
        workspace_id: "ws-1",
        target_type: "channel",
        target_id: "geral",
        message_id: "m2",
      });
    });
    await waitFor(() => expect(screen.getByText("Chegou depois")).toBeInTheDocument());
    expect(
      await screen.findByRole("button", { name: "Ir para o final da conversa, 1 novas mensagens" }),
    ).toBeInTheDocument();
    expect(list.scrollTop).toBe(100);

    // And a reflow afterwards belongs to nobody: the trip is over.
    Object.defineProperty(list, "scrollHeight", { configurable: true, value: 1400 });
    act(() => flushResizeObservers());
    expect(list.scrollTop).toBe(100);
    expect(animated).toHaveBeenCalledTimes(1);
  });

  it("keeps a reader who dragged an overlay scrollbar, which reaches the page only as a scroll", async () => {
    const initialMsg = makeMessage({ id: "m1", bodyText: "Msg" });
    const wsMsg = makeMessage({ id: "m2", senderId: "other-1", bodyText: "Chegou depois" });
    mockFetchChannelMessages.mockResolvedValue(messagePage([initialMsg]));
    vi.mocked(chatApi.fetchChannelMessage).mockResolvedValue(wsMsg);
    vi.mocked(useChatWebSocket).mockImplementation(
      ({ onMessageCreated }: { onMessageCreated: (evt: WSMessageCreatedEvent) => void }) => {
        capturedOnMessageCreatedForBadge = onMessageCreated;
        return {
          toggleReaction: wsMockState.toggleReaction,
          sendTyping: wsMockState.sendTyping,
          connectionStatus: "connected",
        };
      },
    );

    renderWithContext("geral", { currentUserId: "me-123" });
    const list = await screen.findByRole("log");
    await screen.findByText("Msg");

    // A whole conversation of history below them: the trip there is instant
    // (#675), so nothing is animating and the scrollport's position is the
    // navigation's own until somebody else moves it.
    settleListLayout(list, 40_000, 400);
    userScrollTo(list, 0);
    await userEvent.click(
      await screen.findByRole("button", { name: "Ir para o final da conversa" }),
    );
    expect(list.scrollTop).toBe(39_600);

    // The drag: no pointer event reaches the page, only the scroll it caused.
    userScrollTo(list, 5_000);

    await act(async () => {
      capturedOnMessageCreatedForBadge?.({
        type: "message.created",
        event_id: "evt-overlay",
        created_at: new Date().toISOString(),
        workspace_id: "ws-1",
        target_type: "channel",
        target_id: "geral",
        message_id: "m2",
      });
    });
    await waitFor(() => expect(screen.getByText("Chegou depois")).toBeInTheDocument());
    expect(
      await screen.findByRole("button", { name: "Ir para o final da conversa, 1 novas mensagens" }),
    ).toBeInTheDocument();
    expect(list.scrollTop).toBe(5_000);

    // And the reflow that follows has no trip left to retarget.
    Object.defineProperty(list, "scrollHeight", { configurable: true, value: 41_000 });
    act(() => flushResizeObservers());
    expect(list.scrollTop).toBe(5_000);
  });

  it("never leaves an animation running where a drag would reach the page as nothing", async () => {
    const initialMsg = makeMessage({ id: "m1", bodyText: "Msg" });
    const wsMsg = makeMessage({ id: "m2", senderId: "other-1", bodyText: "Chegou depois" });
    mockFetchChannelMessages.mockResolvedValue(messagePage([initialMsg]));
    vi.mocked(chatApi.fetchChannelMessage).mockResolvedValue(wsMsg);
    vi.mocked(useChatWebSocket).mockImplementation(
      ({ onMessageCreated }: { onMessageCreated: (evt: WSMessageCreatedEvent) => void }) => {
        capturedOnMessageCreatedForBadge = onMessageCreated;
        return {
          toggleReaction: wsMockState.toggleReaction,
          sendTyping: wsMockState.sendTyping,
          connectionStatus: "connected",
        };
      },
    );

    renderWithContext("geral", { currentUserId: "me-123" });
    const list = await screen.findByRole("log");
    await screen.findByText("Msg");

    // An overlay scrollbar: the border box has no room for one, so a drag on
    // it is browser chrome and the page is told nothing but the scroll.
    Object.defineProperty(list, "clientWidth", { configurable: true, value: 400 });
    Object.defineProperty(list, "offsetWidth", { configurable: true, value: 400 });
    scrollAwayFromBottom(list);

    const animated = vi.fn();
    list.scrollTo = animated as unknown as typeof list.scrollTo;
    await userEvent.click(
      await screen.findByRole("button", { name: "Ir para o final da conversa" }),
    );

    // Short enough to animate (#675) and instant anyway: an animation nobody
    // could interrupt here is worse than none.
    expect(animated).not.toHaveBeenCalled();
    expect(list.scrollTop).toBe(600);

    // And so the drag — a scroll event and nothing else — is recognised.
    userScrollTo(list, 120);
    await act(async () => {
      capturedOnMessageCreatedForBadge?.({
        type: "message.created",
        event_id: "evt-overlay-smooth",
        created_at: new Date().toISOString(),
        workspace_id: "ws-1",
        target_type: "channel",
        target_id: "geral",
        message_id: "m2",
      });
    });
    await waitFor(() => expect(screen.getByText("Chegou depois")).toBeInTheDocument());
    expect(
      await screen.findByRole("button", { name: "Ir para o final da conversa, 1 novas mensagens" }),
    ).toBeInTheDocument();
    expect(list.scrollTop).toBe(120);

    Object.defineProperty(list, "scrollHeight", { configurable: true, value: 1400 });
    act(() => flushResizeObservers());
    expect(list.scrollTop).toBe(120);
  });

  it("does not mistake the frames of its own animation for the reader", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "m1", bodyText: "Msg" })]),
    );
    renderWithContext("geral", { currentUserId: "me-123" });
    const list = await screen.findByRole("log");
    await screen.findByText("Msg");
    withClassicScrollbar(list);
    scrollAwayFromBottom(list);

    const animated = vi.fn();
    list.scrollTo = animated as unknown as typeof list.scrollTo;
    await userEvent.click(
      await screen.findByRole("button", { name: "Ir para o final da conversa" }),
    );
    expect(animated).toHaveBeenCalledWith({ top: 600, behavior: "smooth" });

    // The animation travelling: every one of these positions is one the trip
    // put the scrollport in, and none of them ends it.
    for (const top of [180, 360, 540]) {
      userScrollTo(list, top);
      expect(
        screen.getByRole("button", { name: "Ir para o final da conversa" }),
      ).toBeInTheDocument();
    }

    // A reflow mid-animation retargets rather than cancels: the trip is still
    // the owner, and it is the one that writes.
    Object.defineProperty(list, "scrollHeight", { configurable: true, value: 1600 });
    act(() => flushResizeObservers());
    expect(list.scrollTop).toBe(1200);
  });

  it("settles on the end when the reader takes over a trip that has already arrived there", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "m1", bodyText: "Msg" })]),
    );
    renderWithContext("geral", { currentUserId: "me-123" });
    const list = await screen.findByRole("log");
    await screen.findByText("Msg");
    withClassicScrollbar(list);
    scrollAwayFromBottom(list);

    const animated = vi.fn();
    list.scrollTo = animated as unknown as typeof list.scrollTo;
    await userEvent.click(
      await screen.findByRole("button", { name: "Ir para o final da conversa" }),
    );
    // The animation reached the end, but the sentinel has not reported yet.
    list.scrollTop = 600;

    fireEvent.keyDown(list, { key: "ArrowDown" });

    // At the end by the geometry, so that is the phase — not a trip that
    // nobody owns any more, which would leave the control on screen for good.
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Ir para o final/ })).not.toBeInTheDocument(),
    );
  });

  it("names the button with the pending count once new messages arrive while reading history", async () => {
    const initialMsg = makeMessage({ id: "m1", bodyText: "Msg" });
    const wsMsg = makeMessage({ id: "m2", senderId: "other-1", bodyText: "Nova enquanto lia" });
    mockFetchChannelMessages.mockResolvedValue(messagePage([initialMsg]));
    vi.mocked(chatApi.fetchChannelMessage).mockResolvedValue(wsMsg);
    vi.mocked(useChatWebSocket).mockImplementation(
      ({ onMessageCreated }: { onMessageCreated: (evt: WSMessageCreatedEvent) => void }) => {
        capturedOnMessageCreatedForBadge = onMessageCreated;
        return {
          toggleReaction: wsMockState.toggleReaction,
          sendTyping: wsMockState.sendTyping,
          connectionStatus: "connected",
        };
      },
    );

    renderWithContext("geral", { currentUserId: "me-123" });
    const list = await screen.findByRole("log");
    await screen.findByText("Msg");
    scrollAwayFromBottom(list);
    await screen.findByRole("button", { name: "Ir para o final da conversa" });

    await act(async () => {
      capturedOnMessageCreatedForBadge?.({
        type: "message.created",
        event_id: "evt-1",
        created_at: new Date().toISOString(),
        workspace_id: "ws-1",
        target_type: "channel",
        target_id: "geral",
        message_id: "m2",
      });
    });

    await waitFor(() => expect(screen.getByText("Nova enquanto lia")).toBeInTheDocument());
    expect(
      await screen.findByRole("button", { name: "Ir para o final da conversa, 1 novas mensagens" }),
    ).toBeInTheDocument();
  });

  it("falls back safely when the saved anchor message no longer exists", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "m1", bodyText: "Única mensagem" })]),
    );

    // Simulate a stale sessionStorage anchor pointing at a message that is no
    // longer part of the loaded window (deleted, or from before retention).
    sessionStorage.setItem(
      "nchat.chat.viewport.v1:me-123:channel:geral",
      JSON.stringify({
        atBottom: false,
        anchorMessageId: "long-gone",
        anchorOffsetPx: 40,
        savedAt: Date.now(),
      }),
    );

    renderWithContext("geral", { currentUserId: "me-123" });

    // Must not hang or crash — falls back to a defined state (bottom, since
    // there is no unread either) instead of an infinite search.
    await screen.findByText("Única mensagem");
    expect(screen.getByTestId("chat-message-area")).toBeInTheDocument();
  });

  it("ignores a stale resolution from a conversation left mid-search after a rapid switch", async () => {
    mockFetchChannelMessages.mockImplementation((channelId: string) => {
      if (channelId === "slow") {
        return new Promise((resolve) =>
          setTimeout(
            () => resolve(messagePage([makeMessage({ id: "slow-1", bodyText: "Lenta" })])),
            50,
          ),
        );
      }
      return Promise.resolve(messagePage([makeMessage({ id: "fast-1", bodyText: "Rápida" })]));
    });

    function SwitchButton() {
      const navigate = useNavigate();
      return (
        <button type="button" onClick={() => navigate("/chat/channel/fast")}>
          trocar
        </button>
      );
    }

    render(
      <MemoryRouter initialEntries={["/chat/channel/slow"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ParentWithContext
                ctx={{ currentUserId: "me-123", workspaceId: "workspace-1", channels: [], dms: [] }}
              />
            }
          >
            <Route
              path="channel/:id"
              element={
                <div>
                  <SwitchButton />
                  <ChatMessageArea kind="channel" />
                </div>
              }
            />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    // Switch away before the slow fetch resolves — must not crash when it
    // eventually does, and must never render the stale conversation's data.
    await new Promise((resolve) => setTimeout(resolve, 10));
    await userEvent.click(screen.getByRole("button", { name: "trocar" }));
    await screen.findByText("Rápida");

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    expect(screen.queryByText("Lenta")).not.toBeInTheDocument();
  });

  // #788: an async reflow (an attachment/document/media preview finishing its
  // layout well after the initial positioning) must not strand the viewport
  // away from the real bottom, nor invent a false reading-history position —
  // but it also must never override a genuine reading-history position. The
  // regression is reproduced generically via the content wrapper's own
  // ResizeObserver (flushResizeObservers, from setupTests) — never coupled to
  // any specific attachment component.
  describe("tail-lock across async reflow (#788)", () => {
    const anchorKey = "nchat.chat.viewport.v1:me-123:channel:geral";

    it("re-pins to the real bottom when content grows asynchronously after opening at the bottom", async () => {
      sessionStorage.removeItem(anchorKey);
      mockFetchChannelMessages.mockResolvedValue(
        messagePage([makeMessage({ id: "m1", bodyText: "Última mensagem" })]),
      );
      renderWithContext("geral", {
        currentUserId: "me-123",
        workspaceId: "workspace-1",
        channels: [{ id: "geral", name: "Geral", type: "public", canWrite: true, unreadCount: 0 }],
      });
      const list = await screen.findByRole("log");
      await screen.findByText("Última mensagem");

      // Content grew (scrollHeight increased) but scrollTop is stale — the
      // geometry an attachment finishing its layout leaves behind.
      Object.defineProperty(list, "scrollHeight", { configurable: true, value: 1000 });
      Object.defineProperty(list, "clientHeight", { configurable: true, value: 400 });
      Object.defineProperty(list, "scrollTop", { configurable: true, writable: true, value: 400 });

      act(() => flushResizeObservers());

      expect(list.scrollTop).toBe(600);
      expect(
        screen.queryByRole("button", { name: "Ir para o final da conversa" }),
      ).not.toBeInTheDocument();
    });

    it("does not pull the viewport back when the user scrolled up but stayed inside the near-bottom threshold", async () => {
      // The phase alone cannot gate the tail-lock: #492's scroll handler
      // assigns AT_BOTTOM anywhere within BOTTOM_THRESHOLD_PX (150) of the
      // end, so a deliberate small scroll up leaves the phase AT_BOTTOM while
      // the viewport is no longer at the real tail. A reflow must respect
      // that intent instead of yanking the reader down.
      sessionStorage.removeItem(anchorKey);
      mockFetchChannelMessages.mockResolvedValue(
        messagePage([makeMessage({ id: "m1", bodyText: "Msg" })]),
      );
      renderWithContext("geral", { currentUserId: "me-123" });
      const list = await screen.findByRole("log");
      await screen.findByText("Msg");

      // Real tail is scrollTop 600; the user scrolls up 100px — still within
      // the 150px near-bottom threshold, so the phase stays AT_BOTTOM.
      settleListLayout(list, 1000, 400);
      userScrollTo(list, 500);
      expect(
        screen.queryByRole("button", { name: "Ir para o final da conversa" }),
      ).not.toBeInTheDocument();

      // Historical content grows underneath them.
      Object.defineProperty(list, "scrollHeight", { configurable: true, value: 1600 });
      act(() => flushResizeObservers());

      expect(list.scrollTop).toBe(500);
    });

    it("keeps following the tail when a scroll event carries a scrollHeight an async reflow already moved", async () => {
      // #788 root cause, in miniature. The tail-lock corrects a reflow with a
      // direct scrollTop write; the scroll event that write produces is
      // delivered a frame later, and a second reflow can land in between. The
      // handler then sees a distance-from-the-tail that belongs to the new
      // layout, not to anything the reader did. Treating it as intent is what
      // disarmed the tail-lock permanently — after that, every later reflow
      // went uncorrected (measured in DEV: 2051px from the tail).
      sessionStorage.removeItem(anchorKey);
      mockFetchChannelMessages.mockResolvedValue(
        messagePage([makeMessage({ id: "m1", bodyText: "Msg" })]),
      );
      renderWithContext("geral", { currentUserId: "me-123" });
      const list = await screen.findByRole("log");
      await screen.findByText("Msg");

      // Settled, and genuinely at the real tail.
      settleListLayout(list, 1000, 400);
      userScrollTo(list, 600);

      // The timeline grew before this scroll event was delivered.
      Object.defineProperty(list, "scrollHeight", { configurable: true, value: 1600 });
      fireEvent.scroll(list);

      // A layout shift alone never becomes READING_HISTORY...
      expect(
        screen.queryByRole("button", { name: "Ir para o final da conversa" }),
      ).not.toBeInTheDocument();
      // ...and the tail-lock is still armed for the reflow that follows.
      act(() => flushResizeObservers());
      expect(list.scrollTop).toBe(1200);
    });

    it("follows the tail while the composer takes room from the list, and lets go at the first scroll", async () => {
      // Issue #1385: files or lines being written shorten the list instead of
      // lengthening the timeline, and the last messages went under them.
      sessionStorage.removeItem(anchorKey);
      mockFetchChannelMessages.mockResolvedValue(
        messagePage([makeMessage({ id: "m1", bodyText: "Msg" })]),
      );
      renderWithContext("geral", { currentUserId: "me-123" });
      const list = await screen.findByRole("log");
      await screen.findByText("Msg");
      expect(observedElements()).toContain(list);
      settleListLayout(list, 1000, 400);
      userScrollTo(list, 600);
      const resizeListTo = (value: number) =>
        Object.defineProperty(list, "clientHeight", { configurable: true, value });

      resizeListTo(300);
      act(() => flushResizeObservers());
      expect(list.scrollTop).toBe(700);

      // The pin's own event arrives after one more line was written.
      resizeListTo(280);
      fireEvent.scroll(list);
      act(() => flushResizeObservers());
      expect(list.scrollTop).toBe(720);

      // The reader's one scroll after a resize is theirs, and it holds.
      resizeListTo(270);
      act(() => flushResizeObservers());
      userScrollTo(list, 620);
      resizeListTo(260);
      act(() => flushResizeObservers());
      expect(list.scrollTop).toBe(620);
    });

    it("stops following the tail on the reader's first real scroll once the layout has stabilised", async () => {
      // #788: the scrollHeight gate must not be a one-way street. It exists to
      // stop a reflow from being mistaken for intent — but the moment the
      // layout settles, an ordinary scroll has to count again, or the reader
      // would be pinned to the tail forever after any attachment loads.
      //
      // The whole sequence in one test, because it is the composition that
      // matters: ignoring the contaminated event (covered above) and honouring
      // a later real one (covered elsewhere) are each true in isolation while
      // the gate could still be stuck between them.
      sessionStorage.removeItem(anchorKey);
      mockFetchChannelMessages.mockResolvedValue(
        messagePage([makeMessage({ id: "m1", bodyText: "Msg" })]),
      );
      renderWithContext("geral", { currentUserId: "me-123" });
      const list = await screen.findByRole("log");
      await screen.findByText("Msg");

      // Following the tail, settled at the real bottom.
      settleListLayout(list, 1000, 400);
      userScrollTo(list, 600);

      // A reflow, and a scroll event delivered against the grown scrollHeight:
      // ignored as intent, so the tail-lock re-pins to the new tail.
      Object.defineProperty(list, "scrollHeight", { configurable: true, value: 1600 });
      fireEvent.scroll(list);
      act(() => flushResizeObservers());
      expect(list.scrollTop).toBe(1200);

      // The pin's own scroll event, now with a stable scrollHeight: still the
      // real tail, so the intent is simply re-affirmed.
      fireEvent.scroll(list);

      // The layout has stabilised and the reader scrolls up ~100px — an
      // ordinary event, stable scrollHeight. It stays inside the 150px
      // courtesy threshold, so the phase remains AT_BOTTOM and no button
      // appears: the phase alone could never express what just happened.
      userScrollTo(list, 1100);
      expect(
        screen.queryByRole("button", { name: "Ir para o final da conversa" }),
      ).not.toBeInTheDocument();

      // Another reflow must respect that: no pull back to the tail.
      Object.defineProperty(list, "scrollHeight", { configurable: true, value: 2200 });
      act(() => flushResizeObservers());
      expect(list.scrollTop).toBe(1100);
    });

    it("does not pull the viewport back to the bottom when the user is reading history and content resizes", async () => {
      sessionStorage.removeItem(anchorKey);
      mockFetchChannelMessages.mockResolvedValue(
        messagePage([makeMessage({ id: "m1", bodyText: "Msg" })]),
      );
      renderWithContext("geral", { currentUserId: "me-123" });
      const list = await screen.findByRole("log");
      await screen.findByText("Msg");

      scrollAwayFromBottom(list);
      await screen.findByRole("button", { name: "Ir para o final da conversa" });
      const scrollTopBefore = list.scrollTop;

      Object.defineProperty(list, "scrollHeight", { configurable: true, value: 1400 });
      act(() => flushResizeObservers());

      expect(list.scrollTop).toBe(scrollTopBefore);
      expect(
        screen.getByRole("button", { name: "Ir para o final da conversa" }),
      ).toBeInTheDocument();
    });

    it("does not pull a restored reading-history position back to the bottom when content resizes", async () => {
      sessionStorage.setItem(
        anchorKey,
        JSON.stringify({
          atBottom: false,
          anchorMessageId: "m1",
          anchorOffsetPx: 0,
          savedAt: Date.now(),
        }),
      );
      mockFetchChannelMessages.mockResolvedValue(
        messagePage([
          makeMessage({ id: "m1", bodyText: "Antiga" }),
          makeMessage({ id: "m2", bodyText: "Mais recente" }),
        ]),
      );
      renderWithContext("geral", { currentUserId: "me-123" });
      const list = await screen.findByRole("log");
      await screen.findByText("Antiga");

      Object.defineProperty(list, "scrollHeight", { configurable: true, value: 1000 });
      Object.defineProperty(list, "clientHeight", { configurable: true, value: 400 });
      Object.defineProperty(list, "scrollTop", { configurable: true, writable: true, value: 0 });

      act(() => flushResizeObservers());

      expect(list.scrollTop).toBe(0);
      expect(
        await screen.findByRole("button", { name: "Ir para o final da conversa" }),
      ).toBeInTheDocument();
    });

    it("re-pins to the real bottom during an in-flight 'Ir para o final' animation if content grows mid-flight", async () => {
      sessionStorage.removeItem(anchorKey);
      mockFetchChannelMessages.mockResolvedValue(
        messagePage([makeMessage({ id: "m1", bodyText: "Msg" })]),
      );
      renderWithContext("geral", { currentUserId: "me-123" });
      const list = await screen.findByRole("log");
      await screen.findByText("Msg");

      scrollAwayFromBottom(list); // scrollHeight=1000, clientHeight=400, scrollTop=0
      const button = await screen.findByRole("button", { name: "Ir para o final da conversa" });
      await userEvent.click(button); // phase -> SCROLLING_TO_BOTTOM

      // Content grows mid-animation — a direct scrollTop write, not a second
      // scrollIntoView, so it can't race the click's own in-flight animation.
      Object.defineProperty(list, "scrollHeight", { configurable: true, value: 1600 });
      act(() => flushResizeObservers());

      expect(list.scrollTop).toBe(1200);
      // Still visible until the bottom sentinel actually confirms arrival —
      // unchanged #492 semantics (scrollTop alone is never "arrival").
      expect(
        screen.getByRole("button", { name: "Ir para o final da conversa" }),
      ).toBeInTheDocument();

      fireBottomSentinel(true);
      await waitFor(() =>
        expect(
          screen.queryByRole("button", { name: "Ir para o final da conversa" }),
        ).not.toBeInTheDocument(),
      );
    });

    it("never persists a false reading-history anchor after a reflow while at the bottom", async () => {
      sessionStorage.removeItem(anchorKey);
      mockFetchChannelMessages.mockResolvedValue(
        messagePage([makeMessage({ id: "m1", bodyText: "Última mensagem" })]),
      );
      const { unmount } = renderWithContext("geral", {
        currentUserId: "me-123",
        workspaceId: "workspace-1",
        channels: [{ id: "geral", name: "Geral", type: "public", canWrite: true, unreadCount: 0 }],
      });
      await screen.findByText("Última mensagem");

      act(() => flushResizeObservers());
      unmount();

      const raw = sessionStorage.getItem(anchorKey);
      expect(raw).not.toBeNull();
      expect(JSON.parse(raw!)).toMatchObject({ atBottom: true, anchorMessageId: null });
    });
  });
});

// ── Favoritos (RF-06) ─────────────────────────────────────────────────────────

describe("ChatMessageArea — favoritar mensagem", () => {
  it("shows the favorite action in the hover menu and confirms via REST", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "m1", isFavorited: false })]),
    );
    mockFavoriteMessage.mockResolvedValue(undefined);
    renderChannelAreaForUser();
    const bubble = await screen.findByTestId("chat-msg-bubble");
    fireEvent.mouseEnter(bubble);

    const star = screen.getByRole("button", { name: "Favoritar mensagem" });
    expect(star).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(star);

    expect(mockFavoriteMessage).toHaveBeenCalledWith("m1");
    fireEvent.mouseEnter(bubble);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Remover dos favoritos" })).toHaveAttribute(
        "aria-pressed",
        "true",
      ),
    );
  });

  it("unfavorites an already-favorited message", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "m1", isFavorited: true })]),
    );
    mockUnfavoriteMessage.mockResolvedValue(undefined);
    renderChannelAreaForUser();
    const bubble = await screen.findByTestId("chat-msg-bubble");
    fireEvent.mouseEnter(bubble);

    await userEvent.click(screen.getByRole("button", { name: "Remover dos favoritos" }));

    expect(mockUnfavoriteMessage).toHaveBeenCalledWith("m1");
    fireEvent.mouseEnter(bubble);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Favoritar mensagem" })).toHaveAttribute(
        "aria-pressed",
        "false",
      ),
    );
  });

  it("shows an error banner and keeps state when the favorite call fails", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "m1", isFavorited: false })]),
    );
    mockFavoriteMessage.mockRejectedValue(new Error("boom"));
    renderChannelAreaForUser();
    const bubble = await screen.findByTestId("chat-msg-bubble");
    fireEvent.mouseEnter(bubble);

    await userEvent.click(screen.getByRole("button", { name: "Favoritar mensagem" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/favorito/i);
    fireEvent.mouseEnter(bubble);
    expect(screen.getByRole("button", { name: "Favoritar mensagem" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });
});

describe("ChatMessageArea — fixar mensagem (RF-05)", () => {
  it("pins a channel message via REST and reloads pins", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    mockFetchPins.mockResolvedValueOnce([]).mockResolvedValue([
      {
        message: makeMessage({ id: "m1", bodyText: "fixe-me" }),
        pinnedByUserId: "mod-1",
        pinnedAt: new Date().toISOString(),
      },
    ]);
    renderChannelAreaForUser();
    const bubble = await screen.findByTestId("chat-msg-bubble");
    fireEvent.mouseEnter(bubble);

    const pinBtn = screen.getByRole("button", { name: "Fixar mensagem" });
    await userEvent.click(pinBtn);

    expect(mockPinMessage).toHaveBeenCalledWith({ kind: "channel", id: "geral" }, "m1");
    // The pins bar appears once the reload resolves, showing the pinned message
    // itself — since issue #435 the bar carries only the most recent pin.
    expect(await screen.findByTestId("chat-pins")).toHaveTextContent("fixe-me");
  });

  it("shows only the most recent pin in the bar and unpins it", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    mockFetchPins.mockResolvedValue([
      {
        message: makeMessage({ id: "m1", senderDisplayName: "Ana", bodyText: "antigo" }),
        pinnedByUserId: "u1",
        pinnedAt: "2026-07-15T10:00:00.000Z",
      },
      {
        message: makeMessage({ id: "m2", senderDisplayName: "Bruno", bodyText: "recente" }),
        pinnedByUserId: "u2",
        pinnedAt: "2026-07-15T12:00:00.000Z",
      },
    ]);
    renderChannelAreaForUser();

    const bar = await screen.findByTestId("chat-pins");
    expect(bar).toHaveTextContent("Bruno:");
    expect(bar).toHaveTextContent("recente");
    // The older pin is not in the bar at all — there is no expandable list.
    expect(bar).not.toHaveTextContent("antigo");

    await userEvent.click(within(bar).getByRole("button", { name: "Desafixar mensagem" }));

    expect(mockUnpinMessage).toHaveBeenCalledWith({ kind: "channel", id: "geral" }, "m2");
  });

  it("shows a defensive error when pin is rejected", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    mockPinMessage.mockRejectedValue(new Error("forbidden"));
    renderChannelAreaForUser();
    const bubble = await screen.findByTestId("chat-msg-bubble");
    fireEvent.mouseEnter(bubble);

    await userEvent.click(screen.getByRole("button", { name: "Fixar mensagem" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/fixar/i);
  });

  it("pins a DM message and reloads DM pins", async () => {
    mockFetchDMMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    mockFetchPins.mockResolvedValueOnce([]).mockResolvedValue([
      {
        message: makeMessage({ id: "m1" }),
        pinnedByUserId: "u1",
        pinnedAt: new Date().toISOString(),
      },
    ]);
    renderDMArea();
    const bubble = await screen.findByTestId("chat-msg-bubble");
    fireEvent.mouseEnter(bubble);

    await userEvent.click(screen.getByRole("button", { name: "Fixar mensagem" }));

    expect(mockPinMessage).toHaveBeenCalledWith({ kind: "dm", id: "dm-juliane" }, "m1");
    expect(await screen.findByTestId("chat-pins")).toHaveTextContent("Olá, mundo!");
  });
});

describe("ChatMessageArea — edição e histórico (RF-13)", () => {
  const ownMessage = () =>
    makeMessage({
      id: "msg-edit",
      senderId: "me-123",
      bodyText: "Texto original",
      bodyFormat: "v2",
    });

  async function openEditor() {
    const bubble = await screen.findByTestId("chat-msg-bubble");
    fireEvent.mouseEnter(bubble);
    await userEvent.click(screen.getByRole("button", { name: "Editar mensagem" }));
    return screen.findByTestId("chat-edit-input-msg-edit");
  }

  it("edits inline, saves the strict body version and shows the edited indicator", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([ownMessage()]));
    mockEditMessage.mockResolvedValue(
      makeMessage({
        ...ownMessage(),
        bodyText: "Texto atualizado",
        bodyFormat: "v2",
        isEdited: true,
        editCount: 1,
        editedAt: "2026-07-13T12:00:00Z",
      }),
    );
    renderChannelAreaForUser();

    const editor = await openEditor();
    expect(editor).toHaveTextContent("Texto original");
    await replaceEditorText(editor, "Texto atualizado");
    await userEvent.click(screen.getByRole("button", { name: "Salvar" }));

    await waitFor(() =>
      expect(mockEditMessage).toHaveBeenCalledWith("msg-edit", "Texto atualizado", 2),
    );
    expect(await screen.findByText("Texto atualizado")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Ver histórico de edições" })).toBeInTheDocument();
  });

  it("applies link safety from the editor response without a reload", async () => {
    const url = "https://example.test/editada";
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ ...ownMessage(), linkSafetyState: "safe" })]),
    );
    mockEditMessage.mockResolvedValue(
      makeMessage({
        ...ownMessage(),
        bodyText: url,
        bodyFormat: "v2",
        isEdited: true,
        editCount: 1,
        editedAt: "2026-08-18T12:00:00Z",
        linkSafetyState: "inconclusive",
        links: [
          {
            ordinal: 0,
            targetKey: "key-edit",
            text: url,
            url,
            hostname: "example.test",
            safety: "unknown",
            click: "interstitial",
            href: "",
            updatedAt: "2026-08-18T12:00:00Z",
          },
        ],
      }),
    );
    renderChannelAreaForUser();

    const editor = await openEditor();
    await replaceEditorText(editor, url);
    await userEvent.click(screen.getByRole("button", { name: "Salvar" }));

    // Issue #807: the per-link state from the response, without a reload — an
    // unverified link is the interstitial button, not an anchor.
    expect(
      await screen.findByRole("button", { name: `${url} — Link não verificado` }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: url })).not.toBeInTheDocument();
    expect(mockFetchChannelMessages).toHaveBeenCalledTimes(1);
  });

  it("cancels an inline edit without calling the API or changing the message", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([ownMessage()]));
    renderChannelAreaForUser();

    const editor = await openEditor();
    await replaceEditorText(editor, "Mudança descartada");
    await userEvent.click(screen.getByRole("button", { name: "Cancelar" }));

    expect(screen.getByText("Texto original")).toBeInTheDocument();
    expect(screen.queryByText("Mudança descartada")).not.toBeInTheDocument();
    expect(mockEditMessage).not.toHaveBeenCalled();
  });

  it("preserves v3 as the edit format and cancels the inline editor with Escape", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ ...ownMessage(), bodyText: "Texto v3", bodyFormat: "v3" })]),
    );
    renderChannelAreaForUser();

    const editor = await openEditor();
    await replaceEditorText(editor, "Mudança v3");
    fireEvent.keyDown(editor, { key: "Escape", code: "Escape" });

    expect(await screen.findByText("Texto v3")).toBeInTheDocument();
    expect(screen.queryByText("Mudança v3")).not.toBeInTheDocument();
    expect(mockEditMessage).not.toHaveBeenCalled();
  });

  it("shows the expired-window error and keeps the persisted content", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([ownMessage()]));
    mockEditMessage.mockRejectedValue(
      new chatApi.MessageEditError(409, "window_expired", "expired"),
    );
    renderChannelAreaForUser();

    const editor = await openEditor();
    await replaceEditorText(editor, "Não persistir");
    await userEvent.click(screen.getByRole("button", { name: "Salvar" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Janela de edição expirada.");
    await userEvent.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(screen.getByText("Texto original")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Ver histórico de edições" }),
    ).not.toBeInTheDocument();
  });

  it("shows rate-limit feedback and keeps the persisted content", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([ownMessage()]));
    mockEditMessage.mockRejectedValue(
      new chatApi.MessageEditError(429, "rate_limited", "rate limited"),
    );
    renderChannelAreaForUser();

    const editor = await openEditor();
    await replaceEditorText(editor, "Não persistir");
    await userEvent.click(screen.getByRole("button", { name: "Salvar" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Aguarde antes de editar novamente.",
    );
    await userEvent.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(screen.getByText("Texto original")).toBeInTheDocument();
  });

  it("shows not-found feedback when the edited message is no longer visible", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([ownMessage()]));
    mockEditMessage.mockRejectedValue(new chatApi.MessageEditError(404, "not_found", "missing"));
    renderChannelAreaForUser();

    const editor = await openEditor();
    await replaceEditorText(editor, "Não persistir");
    await userEvent.click(screen.getByRole("button", { name: "Salvar" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Mensagem não encontrada.");
  });

  it("shows generic feedback when editing fails without a typed API error", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([ownMessage()]));
    mockEditMessage.mockRejectedValue(new TypeError("network unavailable"));
    renderChannelAreaForUser();

    const editor = await openEditor();
    await replaceEditorText(editor, "Não persistir");
    await userEvent.click(screen.getByRole("button", { name: "Salvar" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Não foi possível editar a mensagem.",
    );
  });

  it("hides editing and reloads after a 403 without retaining the optimistic body", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([ownMessage()]));
    mockEditMessage.mockRejectedValue(new chatApi.MessageEditError(403, "forbidden", "forbidden"));
    renderChannelAreaForUser();

    const editor = await openEditor();
    await replaceEditorText(editor, "Não autorizado");
    await userEvent.click(screen.getByRole("button", { name: "Salvar" }));

    await waitFor(() => expect(mockFetchChannelMessages).toHaveBeenCalledTimes(2));
    const bubble = await screen.findByTestId("chat-msg-bubble");
    expect(bubble).toHaveTextContent("Texto original");
    fireEvent.mouseEnter(bubble);
    expect(screen.queryByRole("button", { name: "Editar mensagem" })).not.toBeInTheDocument();
  });

  it("reconciles a message.updated event without reloading the page", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([ownMessage()]));
    renderChannelAreaForUser();
    await screen.findByText("Texto original");
    await waitFor(() => expect(wsMockState.capturedWSMessageUpdated).not.toBeNull());

    await act(async () =>
      wsMockState.capturedWSMessageUpdated?.({
        type: "message.updated",
        target_type: "channel",
        target_id: "geral",
        message_update: {
          message_id: "msg-edit",
          channel_id: "geral",
          body: "Atualizada por WS",
          body_format: "v3",
          edited_at: "2026-07-13T12:00:00Z",
          edit_count: 3,
          is_edited: true,
        },
      }),
    );

    expect(await screen.findByText("Atualizada por WS")).toBeInTheDocument();
    expect(mockFetchChannelMessages).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Ver histórico de edições" })).toBeInTheDocument();
  });

  it("loads history lazily and renders versions through the safe rich-text renderer", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([{ ...ownMessage(), isEdited: true, editCount: 2 }]),
    );
    mockGetMessageHistory
      .mockResolvedValueOnce({
        entries: [
          {
            body: "**Versão segura** <img src=x onerror=alert(1)>",
            bodyFormat: 2,
            versionedAt: "2026-07-13T12:00:00Z",
          },
        ],
        nextCursor: "1",
      })
      .mockResolvedValueOnce({
        entries: [{ body: "Versão inicial", bodyFormat: 1, versionedAt: "2026-07-13T11:00:00Z" }],
      });
    renderChannelAreaForUser();

    expect(mockGetMessageHistory).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByRole("button", { name: "Ver histórico de edições" }));

    const dialog = await screen.findByRole("dialog", { name: "Histórico de edições" });
    expect(dialog).toHaveTextContent("Versão segura");
    expect(dialog.querySelector("strong")).toHaveTextContent("Versão segura");
    expect(dialog.querySelector("img")).toBeNull();
    expect(mockGetMessageHistory).toHaveBeenCalledWith("msg-edit", {
      cursor: undefined,
      limit: 50,
    });
    await userEvent.click(screen.getByRole("button", { name: "Carregar mais" }));
    expect(await screen.findByText("Versão inicial")).toBeInTheDocument();
    expect(mockGetMessageHistory).toHaveBeenLastCalledWith("msg-edit", {
      cursor: "1",
      limit: 50,
    });
  });
});

describe("ChatMessageArea — exclusão com placeholder (RF-14)", () => {
  const ownMessage = () =>
    makeMessage({ id: "msg-delete", senderId: "me-123", bodyText: "Conteúdo privado" });

  async function revealDeleteAction() {
    const bubble = await screen.findByTestId("chat-msg-bubble");
    fireEvent.mouseEnter(bubble);
    return screen.findByRole("button", { name: "Excluir mensagem" });
  }

  it("confirms, prevents duplicate submission and replaces the message in place", async () => {
    const original = ownMessage();
    const deletedAt = "2026-07-14T12:00:00Z";
    let resolveDelete!: (message: Message) => void;
    mockFetchChannelMessages.mockResolvedValue(messagePage([original]));
    mockDeleteMessage.mockImplementation(() => new Promise((resolve) => (resolveDelete = resolve)));
    vi.spyOn(window, "confirm").mockReturnValue(true);
    renderChannelAreaForUser();

    await userEvent.click(await revealDeleteAction());

    const loadingButton = screen.getByRole("button", { name: "Excluindo mensagem" });
    expect(loadingButton).toBeDisabled();
    expect(loadingButton).toHaveAttribute("aria-busy", "true");
    await userEvent.click(loadingButton);
    expect(mockDeleteMessage).toHaveBeenCalledTimes(1);

    act(() =>
      resolveDelete(
        makeMessage({
          ...original,
          bodyText: "",
          status: "deleted",
          isRemoved: true,
          deletedAt,
          updatedAt: deletedAt,
        }),
      ),
    );

    expect(await screen.findByText("Mensagem removida.")).toBeInTheDocument();
    expect(screen.queryByText("Conteúdo privado")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Editar mensagem" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Excluir mensagem/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Reagir/ })).not.toBeInTheDocument();
  });

  it("cancels confirmation without calling DELETE", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([ownMessage()]));
    vi.spyOn(window, "confirm").mockReturnValue(false);
    renderChannelAreaForUser();

    await userEvent.click(await revealDeleteAction());

    expect(mockDeleteMessage).not.toHaveBeenCalled();
    expect(screen.getByText("Conteúdo privado")).toBeInTheDocument();
  });

  it("keeps the original message and shows generic feedback on failure", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([ownMessage()]));
    mockDeleteMessage.mockRejectedValue(new Error("authorization detail"));
    vi.spyOn(window, "confirm").mockReturnValue(true);
    renderChannelAreaForUser();

    await userEvent.click(await revealDeleteAction());

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Não foi possível excluir a mensagem. Tente novamente.",
    );
    expect(screen.getByText("Conteúdo privado")).toBeInTheDocument();
  });

  it("does not offer deletion to another author or to a removed message", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({ id: "other", senderId: "other-user", bodyText: "de outro" }),
        makeMessage({
          id: "removed",
          senderId: "me-123",
          bodyText: "conteúdo residual",
          status: "deleted",
          isRemoved: true,
        }),
      ]),
    );
    renderChannelAreaForUser();

    const bubbles = await screen.findAllByTestId("chat-msg-bubble");
    for (const bubble of bubbles) fireEvent.mouseEnter(bubble);

    expect(screen.queryByRole("button", { name: "Excluir mensagem" })).not.toBeInTheDocument();
    expect(screen.getByText("Mensagem removida.")).toBeInTheDocument();
    expect(screen.queryByText("conteúdo residual")).not.toBeInTheDocument();
  });

  it("replaces a reply quote when the referenced message is deleted over WebSocket", async () => {
    const original = ownMessage();
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        original,
        makeMessage({
          id: "reply",
          bodyText: "resposta",
          quoted: {
            id: original.id,
            authorId: original.senderId,
            bodyText: original.bodyText,
            bodyFormat: "v1",
            isRemoved: false,
            deletedAt: null,
            createdAt: original.createdAt,
            linkSafetyState: "",
          },
        }),
      ]),
    );
    renderChannelAreaForUser();
    expect(await screen.findAllByText("Conteúdo privado")).toHaveLength(2);

    act(() =>
      wsMockState.capturedWSMessageUpdated?.({
        type: "message.updated",
        target_type: "channel",
        target_id: "geral",
        message_update: {
          message_id: original.id,
          channel_id: "geral",
          body: "",
          body_format: "v1",
          edited_at: "",
          edit_count: 0,
          is_edited: false,
          status: "deleted",
          is_removed: true,
          deleted_at: "2026-07-14T12:00:00Z",
        },
      }),
    );

    expect(await screen.findByText("Mensagem removida.")).toBeInTheDocument();
    expect(screen.getByText("Mensagem original indisponível.")).toBeInTheDocument();
    expect(screen.queryByText("Conteúdo privado")).not.toBeInTheDocument();
    expect(screen.getByText("resposta")).toBeInTheDocument();
  });
});

// ── Painel de detalhes do canal (issue #435) ─────────────────────────────────

/**
 * Renders the message area under a route that can switch channels without
 * remounting the component, which is exactly the condition the panel's
 * behaviour depends on: React Router updates the :id parameter in place, so
 * ChatMessageArea (and the panel state it owns) survives the navigation.
 */
function renderChannelSwitcher(currentUserId = "me-123") {
  function Switcher() {
    const navigate = useNavigate();
    return (
      <>
        <button type="button" onClick={() => navigate("/chat/channel/outro")}>
          ir para outro canal
        </button>
        <ParentWithContext
          ctx={{ currentUserId, workspaceId: "workspace-1", channels: [], dms: [] }}
        />
      </>
    );
  }
  return render(
    <MemoryRouter initialEntries={["/chat/channel/geral"]}>
      <Routes>
        <Route path="/chat" element={<Switcher />}>
          <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

function detailsToggle() {
  return screen.getByRole("button", { name: "Detalhes do canal" });
}

/**
 * Renders the message area with a *mutable* channel list in the outlet context.
 *
 * The two gestures are real buttons, like renderChannelSwitcher's, so a test can
 * navigate or apply `afterRename` — exactly what the sidebar refetch and the
 * channel.updated event produce — without remounting ChatMessageArea or the
 * panel it owns.
 */
function renderChannelsWithMutableNames(
  initial: ChatOutletContext["channels"],
  afterRename: ChatOutletContext["channels"] = initial,
) {
  function Host() {
    const [channels, setChannels] = useState(initial);
    const navigate = useNavigate();
    return (
      <>
        <button type="button" onClick={() => navigate("/chat/channel/outro")}>
          ir para outro canal
        </button>
        <button type="button" onClick={() => setChannels(afterRename)}>
          aplicar renomeacao
        </button>
        <ParentWithContext
          ctx={{ currentUserId: "me-123", workspaceId: "workspace-1", channels, dms: [] }}
        />
      </>
    );
  }
  render(
    <MemoryRouter initialEntries={["/chat/channel/geral"]}>
      <Routes>
        <Route path="/chat" element={<Host />}>
          <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

function detailsRequestsFor(channelId: string): number {
  return mockFetchChannelDetails.mock.calls.filter((call) => call[0] === channelId).length;
}

const namedChannel = (id: string, name: string): ChatOutletContext["channels"][number] => ({
  id,
  name,
  type: "public",
  canWrite: true,
});

// ── Detalhes e renomeação (issue #527) ───────────────────────────────────────
//
// The panel holds its own copy of display_name from GET /details, so a rename of
// the conversation it is showing has to make it refetch. What must NOT happen is
// that same refetch firing on navigation: useConversationDetails already loads
// the new target from its own kind/id effect, and a second request would abort
// and repeat it.

describe("ChatMessageArea — detalhes e renomeação do canal (#527)", () => {
  it("requests the new channel's details exactly once when switching channels", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderChannelsWithMutableNames([
      namedChannel("geral", "Geral"),
      namedChannel("outro", "Outro"),
    ]);
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(detailsToggle());
    await screen.findByTestId("chat-conversation-details");
    expect(detailsRequestsFor("geral")).toBe(1);

    await userEvent.click(screen.getByRole("button", { name: "ir para outro canal" }));
    await waitFor(() => expect(detailsRequestsFor("outro")).toBeGreaterThan(0));

    expect(detailsRequestsFor("outro")).toBe(1);
    expect(detailsRequestsFor("geral")).toBe(1);
  });

  it("refetches the open panel exactly once when its own channel is renamed", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    // What the sidebar refetch produces after a rename, locally or from
    // channel.updated: the same id under a new name.
    renderChannelsWithMutableNames(
      [namedChannel("geral", "Geral")],
      [namedChannel("geral", "Plataforma")],
    );
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(detailsToggle());
    await screen.findByTestId("chat-conversation-details");
    expect(detailsRequestsFor("geral")).toBe(1);

    await userEvent.click(screen.getByRole("button", { name: "aplicar renomeacao" }));
    await waitFor(() => expect(detailsRequestsFor("geral")).toBe(2));

    // The header converges from the outlet context, and the route did not move.
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Plataforma");
    expect(detailsRequestsFor("geral")).toBe(2);
  });

  // A closed panel has no target and nothing to refresh: a rename must not be a
  // reason to fetch details nobody is looking at.
  it("does not request details at all when the panel is closed during a rename", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderChannelsWithMutableNames(
      [namedChannel("geral", "Geral")],
      [namedChannel("geral", "Plataforma")],
    );
    await screen.findByTestId("chat-msg-bubble");
    expect(screen.queryByTestId("chat-conversation-details")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "aplicar renomeacao" }));

    // The header still converges — it reads the outlet context, not /details.
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Plataforma");
    expect(detailsRequestsFor("geral")).toBe(0);
    expect(mockFetchChannelDetails).not.toHaveBeenCalled();
  });

  it("does not refetch the open panel when a different channel is renamed", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderChannelsWithMutableNames(
      [namedChannel("geral", "Geral"), namedChannel("outro", "Outro")],
      [namedChannel("geral", "Geral"), namedChannel("outro", "Plataforma")],
    );
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(detailsToggle());
    await screen.findByTestId("chat-conversation-details");
    expect(detailsRequestsFor("geral")).toBe(1);

    await userEvent.click(screen.getByRole("button", { name: "aplicar renomeacao" }));

    expect(detailsRequestsFor("geral")).toBe(1);
    expect(detailsRequestsFor("outro")).toBe(0);
  });
});

describe("ChatMessageArea — painel de detalhes do canal (#435)", () => {
  it("opens and closes from the header control, reflecting the state in aria-expanded", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderChannelAreaForUser();
    await screen.findByTestId("chat-msg-bubble");

    const toggle = detailsToggle();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("chat-conversation-details")).not.toBeInTheDocument();

    await userEvent.click(toggle);
    expect(await screen.findByTestId("chat-conversation-details")).toBeInTheDocument();
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    // The control names the panel it opens.
    expect(toggle.getAttribute("aria-controls")).toBe(
      screen.getByTestId("chat-conversation-details").id,
    );

    await userEvent.click(toggle);
    expect(screen.queryByTestId("chat-conversation-details")).not.toBeInTheDocument();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  it("returns focus to the header control when the panel closes itself", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderChannelAreaForUser();
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(detailsToggle());
    await screen.findByTestId("chat-conversation-details");

    await userEvent.click(screen.getByRole("button", { name: "Fechar detalhes do canal" }));

    expect(detailsToggle()).toHaveFocus();
  });

  // Issue #467: below the wide-desktop threshold the panel covers the
  // conversation, and a keyboard user has to be able to get back out of it.
  // Wired once rather than by width, so the gesture is the same in both
  // compositions.
  it("closes on Escape and returns focus to the header control", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderChannelAreaForUser();
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(detailsToggle());
    await screen.findByTestId("chat-conversation-details");

    await userEvent.keyboard("{Escape}");

    expect(screen.queryByTestId("chat-conversation-details")).not.toBeInTheDocument();
    expect(detailsToggle()).toHaveFocus();
  });

  it("is not offered in a DM, which has no channel details to show", async () => {
    mockFetchDMMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderDMArea();
    await screen.findByTestId("chat-msg-bubble");

    expect(screen.queryByRole("button", { name: "Detalhes do canal" })).not.toBeInTheDocument();
    expect(mockFetchChannelDetails).not.toHaveBeenCalled();
  });

  it("does not remount the conversation or lose a typed draft when it opens and closes", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderChannelAreaForUser();
    await screen.findByTestId("chat-msg-bubble");

    const editor = screen.getByTestId("chat-composer-input");
    await fillEditor(editor, "rascunho preservado");
    const listBefore = screen.getByRole("log", { name: "Mensagens" });
    const messageRequestsBefore = mockFetchChannelMessages.mock.calls.length;

    await userEvent.click(detailsToggle());
    await screen.findByTestId("chat-conversation-details");
    await userEvent.click(detailsToggle());

    // Same DOM node: the scroll container was reconciled in place, never
    // recreated, so the scroll position and the list state are intact.
    expect(screen.getByRole("log", { name: "Mensagens" })).toBe(listBefore);
    expect(screen.getByTestId("chat-composer-input")).toHaveTextContent("rascunho preservado");
    // No refetch: useMessages was never restarted.
    expect(mockFetchChannelMessages.mock.calls.length).toBe(messageRequestsBefore);
  });

  it("stays open across a channel switch and reloads every section for the new channel", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    mockFetchChannelAttachments.mockImplementation((target: { id: string }) =>
      Promise.resolve([
        {
          id: `a-${target.id}`,
          filename: `arquivo-${target.id}.pdf`,
          contentType: "application/pdf",
          size: 1024,
          status: "clean" as const,
          createdAt: "2026-07-15T12:00:00.000Z",
        },
      ]),
    );
    renderChannelSwitcher();
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(detailsToggle());
    expect(await screen.findByText("Membro de geral")).toBeInTheDocument();
    expect(await screen.findByText("arquivo-geral.pdf")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "ir para outro canal" }));

    // The panel is still open and now describes the channel the user switched to.
    expect(await screen.findByText("Membro de outro")).toBeInTheDocument();
    expect(await screen.findByText("arquivo-outro.pdf")).toBeInTheDocument();
    expect(screen.queryByText("Membro de geral")).not.toBeInTheDocument();
    expect(screen.queryByText("arquivo-geral.pdf")).not.toBeInTheDocument();
  });

  it("ignores a late answer for the channel the user has already left", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    let resolveFirst: (value: ReturnType<typeof channelDetailsFor>) => void = () => {};
    mockFetchChannelDetails
      .mockImplementationOnce(
        () =>
          new Promise<ReturnType<typeof channelDetailsFor>>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementation((channelId: string) => Promise.resolve(channelDetailsFor(channelId)));

    renderChannelSwitcher();
    await screen.findByTestId("chat-msg-bubble");
    await userEvent.click(detailsToggle());

    await userEvent.click(screen.getByRole("button", { name: "ir para outro canal" }));
    expect(await screen.findByText("Membro de outro")).toBeInTheDocument();

    // The abandoned channel finally answers. Its members must not appear.
    await act(async () => {
      resolveFirst(channelDetailsFor("geral"));
    });

    expect(screen.getByText("Membro de outro")).toBeInTheDocument();
    expect(screen.queryByText("Membro de geral")).not.toBeInTheDocument();
  });

  it("keeps the channel section rendered when only the files request fails", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    mockFetchChannelAttachments.mockRejectedValue(new Error("file-service indisponível"));
    renderChannelAreaForUser();
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(detailsToggle());

    expect(await screen.findByText("Não foi possível carregar os arquivos.")).toBeInTheDocument();
    expect(screen.getByText(/Canal público/)).toBeInTheDocument();
  });

  it("shows the same pinned message in the bar and in the panel", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    mockFetchPins.mockResolvedValue([
      {
        message: makeMessage({ id: "m-old", senderDisplayName: "Ana", bodyText: "pin antigo" }),
        pinnedByUserId: "u1",
        pinnedAt: "2026-07-15T10:00:00.000Z",
      },
      {
        message: makeMessage({ id: "m-new", senderDisplayName: "Bruno", bodyText: "pin recente" }),
        pinnedByUserId: "u2",
        pinnedAt: "2026-07-15T12:00:00.000Z",
      },
    ]);
    renderChannelAreaForUser();
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(detailsToggle());

    // One usePins instance: the bar shows its latest pin, the panel the whole
    // collection in the server's order (issue #896).
    const bar = await screen.findByTestId("chat-pins");
    const list = await screen.findByRole("list", { name: "Mensagens fixadas" });
    expect(bar).toHaveTextContent("pin recente");
    expect(bar).not.toHaveTextContent("pin antigo");
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("pin antigo");
    expect(rows[1]).toHaveTextContent("pin recente");
  });

  it("updates the bar and the panel together after an unpin", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    mockFetchPins.mockResolvedValueOnce([
      {
        message: makeMessage({ id: "m-new", senderDisplayName: "Bruno", bodyText: "pin recente" }),
        pinnedByUserId: "u2",
        pinnedAt: "2026-07-15T12:00:00.000Z",
      },
    ]);
    // The reload after the unpin returns the channel with nothing pinned.
    mockFetchPins.mockResolvedValue([]);
    renderChannelAreaForUser();
    await screen.findByTestId("chat-msg-bubble");
    await userEvent.click(detailsToggle());
    await screen.findByRole("list", { name: "Mensagens fixadas" });

    await userEvent.click(
      within(screen.getByTestId("chat-pins")).getByRole("button", { name: "Desafixar mensagem" }),
    );

    expect(mockUnpinMessage).toHaveBeenCalledWith({ kind: "channel", id: "geral" }, "m-new");
    await waitFor(() => expect(screen.queryByTestId("chat-pins")).not.toBeInTheDocument());
    expect(screen.getByTestId("chat-details-pin-empty")).toBeInTheDocument();
  });

  it("requests only the selected channel and never a stale one", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderChannelAreaForUser();
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(detailsToggle());
    await screen.findByTestId("chat-conversation-details");

    expect(mockFetchChannelDetails).toHaveBeenCalledWith("geral", expect.any(AbortSignal));
    expect(mockFetchChannelAttachments).toHaveBeenCalledWith(
      { kind: "channel", id: "geral" },
      expect.any(Number),
      expect.any(AbortSignal),
    );
  });
});

// ── Mensagens fixadas no painel de detalhes (issue #896) ─────────────────────

describe("ChatMessageArea — mensagens fixadas no painel (#896)", () => {
  function LocationProbe() {
    const location = useLocation();
    return <span data-testid="location">{`${location.pathname}${location.search}`}</span>;
  }

  function renderWithLocation() {
    return render(
      <MemoryRouter initialEntries={["/chat/channel/geral"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <>
                <ParentWithContext
                  ctx={{
                    currentUserId: "me-123",
                    workspaceId: "workspace-1",
                    channels: [],
                    dms: [],
                  }}
                />
                <LocationProbe />
              </>
            }
          >
            <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
  }

  function pinned(id: string, bodyText: string, pinnedAt = "2026-07-15T12:00:00.000Z") {
    return {
      message: makeMessage({ id, senderDisplayName: "Bruno", bodyText }),
      pinnedByUserId: "u2",
      pinnedAt,
    };
  }

  function pinsList() {
    return screen.findByRole("list", { name: "Mensagens fixadas" });
  }

  function lastWSOptions() {
    const call = vi.mocked(useChatWebSocket).mock.lastCall;
    if (!call) throw new Error("useChatWebSocket was never called");
    return call[0];
  }

  it("opens the panel from the pins already loaded, without fetching them again", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    mockFetchPins.mockResolvedValue([pinned("m-a", "primeiro")]);
    renderWithLocation();
    await screen.findByTestId("chat-pins");
    const requestsBefore = mockFetchPins.mock.calls.length;

    await userEvent.click(detailsToggle());

    expect(await pinsList()).toHaveTextContent("primeiro");
    expect(mockFetchPins.mock.calls.length).toBe(requestsBefore);
  });

  it("navigates to the pinned message through the conversation's deep link", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    mockFetchPins.mockResolvedValue([pinned("m/a b", "primeiro")]);
    renderWithLocation();
    await screen.findByTestId("chat-msg-bubble");
    await userEvent.click(detailsToggle());
    const list = await pinsList();

    await userEvent.click(
      within(list).getByRole("button", { name: /^Ir para a mensagem de Bruno/ }),
    );

    expect(screen.getByTestId("location")).toHaveTextContent("/chat/channel/geral?message=m%2Fa+b");
    // Same conversation, panel still open: navigating is not closing.
    expect(screen.getByTestId("chat-conversation-details")).toBeInTheDocument();
  });

  it("travels to the same pinned message again on a second activation", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "m-a", bodyText: "fixada" }), makeMessage({ id: "m-b" })]),
    );
    mockFetchPins.mockResolvedValue([pinned("m-a", "fixada")]);
    renderWithLocation();
    await screen.findAllByTestId("chat-msg-bubble");
    await userEvent.click(detailsToggle());
    const list = await pinsList();
    const target = () => document.querySelector('[data-message-id="m-a"]');
    const open = () => within(list).getByRole("button", { name: /^Ir para a mensagem de Bruno/ });

    await userEvent.click(open());
    await waitFor(() => expect(target()).toHaveClass("chat-msg-area__msg--highlight"));
    // The highlight ends; the URL still names m-a.
    await waitFor(() => expect(target()).not.toHaveClass("chat-msg-area__msg--highlight"), {
      timeout: 3_000,
    });
    expect(screen.getByTestId("location")).toHaveTextContent("?message=m-a");

    await userEvent.click(open());

    await waitFor(() => expect(target()).toHaveClass("chat-msg-area__msg--highlight"));
    expect(screen.getByTestId("location")).toHaveTextContent("/chat/channel/geral?message=m-a");
  });

  it("does not move focus when a pin whose unpin was refused later leaves by realtime", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    mockUnpinMessage.mockRejectedValueOnce(new Error("forbidden"));
    mockFetchPins
      .mockResolvedValueOnce([pinned("m-a", "primeiro"), pinned("m-b", "segundo")])
      .mockResolvedValue([pinned("m-b", "segundo")]);
    renderWithLocation();
    await screen.findByTestId("chat-msg-bubble");
    await userEvent.click(detailsToggle());
    const list = await pinsList();
    const unpinFirst = () =>
      within(within(list).getAllByRole("listitem")[0]).getByRole("button", {
        name: /^Desafixar mensagem de Bruno/,
      });

    await userEvent.click(within(list).getAllByRole("button", { name: /^Desafixar mensagem/ })[0]);

    // Refused: said so, released, still listed, focus where the reader left it.
    expect(await screen.findByText("Não foi possível desafixar a mensagem.")).toBeVisible();
    await waitFor(() => expect(unpinFirst()).not.toHaveAttribute("aria-disabled"));
    expect(list).toHaveTextContent("primeiro");
    expect(unpinFirst()).toHaveFocus();

    // Someone else unpins it; the realtime reload removes the row under focus.
    act(() =>
      lastWSOptions().onPinUpdated?.({
        type: "pin.updated",
        target_type: "channel",
        target_id: "geral",
        message_id: "m-a",
        pin: { message_id: "m-a", actor_user_id: "u2", pinned: false },
      }),
    );
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(1));

    for (const button of within(list).getAllByRole("button")) {
      expect(button).not.toHaveFocus();
    }
    expect(mockUnpinMessage).toHaveBeenCalledTimes(1);
  });

  it("keeps the list and offers a retry when the read after an unpin fails", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    mockFetchPins
      .mockResolvedValueOnce([pinned("m-a", "primeiro")])
      .mockRejectedValueOnce(new Error("pins indisponível"))
      .mockResolvedValue([]);
    renderWithLocation();
    await screen.findByTestId("chat-msg-bubble");
    await userEvent.click(detailsToggle());
    const list = await pinsList();

    await userEvent.click(
      within(list).getByRole("button", { name: /^Desafixar mensagem de Bruno/ }),
    );

    expect(
      await screen.findByText("Não foi possível atualizar as mensagens fixadas."),
    ).toBeVisible();
    expect(list).toHaveTextContent("primeiro");
    // Not reported as a failed unpin, and not left pending.
    expect(screen.queryByText("Não foi possível desafixar a mensagem.")).not.toBeInTheDocument();
    expect(
      within(list).getByRole("button", { name: /^Desafixar mensagem de Bruno/ }),
    ).not.toHaveAttribute("aria-disabled");

    await userEvent.click(screen.getByRole("button", { name: "Tentar novamente" }));

    expect(await screen.findByTestId("chat-details-pin-empty")).toBeInTheDocument();
    expect(
      screen.queryByText("Não foi possível atualizar as mensagens fixadas."),
    ).not.toBeInTheDocument();
    expect(mockUnpinMessage).toHaveBeenCalledTimes(1);
  });

  it("unpins without navigating and converges on the authoritative reload", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    mockFetchPins
      .mockResolvedValueOnce([pinned("m-a", "primeiro"), pinned("m-b", "segundo")])
      .mockResolvedValue([pinned("m-b", "segundo")]);
    renderWithLocation();
    await screen.findByTestId("chat-msg-bubble");
    await userEvent.click(detailsToggle());
    const list = await pinsList();

    const unpin = within(list).getAllByRole("button", { name: /^Desafixar mensagem de Bruno/ });
    await userEvent.click(unpin[0]);

    expect(mockUnpinMessage).toHaveBeenCalledWith({ kind: "channel", id: "geral" }, "m-a");
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(1));
    expect(list).toHaveTextContent("segundo");
    expect(screen.getByTestId("location")).toHaveTextContent(/^\/chat\/channel\/geral$/);
  });

  it("converges on a pin.updated event without a page reload", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    mockFetchPins
      .mockResolvedValueOnce([])
      .mockResolvedValue([pinned("m-a", "fixado por outra pessoa")]);
    renderWithLocation();
    await screen.findByTestId("chat-msg-bubble");
    await userEvent.click(detailsToggle());
    expect(await screen.findByTestId("chat-details-pin-empty")).toBeInTheDocument();

    act(() =>
      lastWSOptions().onPinUpdated?.({
        type: "pin.updated",
        target_type: "channel",
        target_id: "geral",
        message_id: "m-a",
        pin: { message_id: "m-a", actor_user_id: "u2", pinned: true },
      }),
    );

    expect(await pinsList()).toHaveTextContent("fixado por outra pessoa");
  });

  it("re-reads the pins when the subscription comes back after a reconnect", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    mockFetchPins
      .mockResolvedValueOnce([pinned("m-a", "antes da queda")])
      .mockResolvedValue([pinned("m-b", "depois da queda")]);
    renderWithLocation();
    await screen.findByTestId("chat-msg-bubble");
    await userEvent.click(detailsToggle());
    expect(await pinsList()).toHaveTextContent("antes da queda");

    act(() =>
      wsMockState.capturedSubscribed?.({
        type: "subscribed",
        operation: "subscribe",
        target_type: "channel",
        target_id: "geral",
      }),
    );

    await waitFor(async () => expect(await pinsList()).toHaveTextContent("depois da queda"));
    expect(await pinsList()).not.toHaveTextContent("antes da queda");
  });

  it("never shows the previous channel's pins after a switch, even when they answer late", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    let resolveGeral!: (value: unknown[]) => void;
    mockFetchPins.mockImplementation((target: { id: string }) =>
      target.id === "geral"
        ? new Promise<unknown[]>((resolve) => {
            resolveGeral = resolve;
          })
        : Promise.resolve([pinned("m-outro", "pin do outro canal")]),
    );
    renderChannelSwitcher();
    await screen.findByTestId("chat-msg-bubble");
    await userEvent.click(detailsToggle());
    expect(await screen.findByText("Carregando mensagens fixadas…")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "ir para outro canal" }));
    expect(await pinsList()).toHaveTextContent("pin do outro canal");

    await act(async () => resolveGeral([pinned("m-geral", "pin do geral")]));

    expect(screen.queryByText("pin do geral")).not.toBeInTheDocument();
    expect(await pinsList()).toHaveTextContent("pin do outro canal");
  });
});

// ── Ciclo de vida da superfície de detalhes (issue #891) ─────────────────────
//
// #435/#441/#443 already cover what the panel *shows* and that opening it does
// not throw the draft away. What was never pinned down is the rest of the
// shell's promise: that the toggle is the only authority for open/closed, that
// closing through it leaves the reader where they were, and that the reading
// position and the reply in progress survive the surface coming and going.

describe("ChatMessageArea — ciclo de vida do painel de detalhes (#891)", () => {
  it("keeps focus on the trigger when the panel is closed through it", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderChannelAreaForUser();
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(detailsToggle());
    await screen.findByTestId("chat-conversation-details");
    // The panel took focus on open; closing through the header control has to
    // hand it back to that control rather than drop it on <body>.
    expect(screen.getByRole("button", { name: "Fechar detalhes do canal" })).toHaveFocus();

    await userEvent.click(detailsToggle());

    expect(screen.queryByTestId("chat-conversation-details")).not.toBeInTheDocument();
    expect(detailsToggle()).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);
  });

  it("keeps the reading position and the scroll-to-bottom affordance across a toggle", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([makeMessage({ id: "m1", bodyText: "Antiga" })]),
    );
    renderChannelAreaForUser();
    await screen.findByTestId("chat-msg-bubble");

    const list = screen.getByRole("log", { name: "Mensagens" });
    settleListLayout(list, 1000, 400);
    userScrollTo(list, 240);
    await screen.findByRole("button", { name: "Ir para o final da conversa" });

    await userEvent.click(detailsToggle());
    await screen.findByTestId("chat-conversation-details");
    await userEvent.click(detailsToggle());

    // Same element, same offset: nothing remounted the scrollport, and no
    // scroll authority treated the panel's arrival as a reason to re-position.
    expect(screen.getByRole("log", { name: "Mensagens" })).toBe(list);
    expect(list.scrollTop).toBe(240);
    expect(screen.getByRole("button", { name: "Ir para o final da conversa" })).toBeInTheDocument();
  });

  it("keeps the reply in progress across a toggle", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({ id: "m1", senderDisplayName: "Ana", bodyText: "mensagem respondida" }),
      ]),
    );
    renderChannelAreaForUser();

    const bubble = await screen.findByTestId("chat-msg-bubble");
    fireEvent.mouseEnter(bubble);
    await userEvent.click(screen.getByRole("button", { name: "Responder" }));
    expect(screen.getByTestId("chat-composer-quote")).toHaveTextContent("Ana");

    await userEvent.click(detailsToggle());
    await screen.findByTestId("chat-conversation-details");
    await userEvent.click(detailsToggle());

    const quote = screen.getByTestId("chat-composer-quote");
    expect(quote).toHaveTextContent("Ana");
    expect(quote).toHaveTextContent("mensagem respondida");
  });

  it("keeps the draft through open, close and open again", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderChannelAreaForUser();
    await screen.findByTestId("chat-msg-bubble");

    await fillEditor(screen.getByTestId("chat-composer-input"), "rascunho entre aberturas");
    const toggle = detailsToggle();

    await userEvent.click(toggle);
    await screen.findByTestId("chat-conversation-details");
    await userEvent.click(toggle);
    await userEvent.click(toggle);

    expect(await screen.findByTestId("chat-conversation-details")).toBeInTheDocument();
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("chat-composer-input")).toHaveTextContent("rascunho entre aberturas");
  });
});

// ── Painel de detalhes do grupo (issue #441) ─────────────────────────────────

const groupConversationId = "grupo-infra";
const directConversationId = "dm-juliane";

/**
 * Renders a DM route whose outlet context carries the sidebar's conversation
 * records, so the component resolves the conversation type from the domain
 * discriminant (`direct` / `group`) exactly as it does in the app — never from
 * the URL or from the conversation's name.
 */
function renderDMWithContext(
  dmId: string,
  currentUserId = "me-123",
  // A legacy DM whose counterpart the sidebar could not resolve is a real
  // shape, so it is a fixture option rather than a separate render helper.
  { withCounterpart = true }: { withCounterpart?: boolean } = {},
) {
  return render(
    <MemoryRouter initialEntries={[`/chat/dm/${dmId}`]}>
      <Routes>
        <Route
          path="/chat"
          element={
            <ParentWithContext
              ctx={{
                currentUserId,
                workspaceId: "workspace-1",
                channels: [],
                dms: [
                  {
                    id: groupConversationId,
                    type: "group",
                    name: "Time de Infra",
                    participants: [],
                  },
                  {
                    id: directConversationId,
                    type: "1:1",
                    name: "Juliane",
                    participants: [],
                    counterpart: withCounterpart
                      ? { userId: "juliane-1", displayName: "Juliane" }
                      : undefined,
                  },
                ],
              }}
            />
          }
        >
          <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

function groupToggle() {
  return screen.getByRole("button", { name: "Detalhes do grupo" });
}

describe("ChatMessageArea — painel de detalhes do grupo (#441)", () => {
  it("offers the details control in an ad-hoc group", async () => {
    mockFetchDMMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderDMWithContext(groupConversationId);
    await screen.findByTestId("chat-msg-bubble");

    const toggle = groupToggle();
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    await userEvent.click(toggle);

    const panel = await screen.findByTestId("chat-conversation-details");
    expect(panel).toHaveAttribute("data-conversation-kind", "group");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle.getAttribute("aria-controls")).toBe(panel.id);
    expect(screen.getByRole("heading", { name: "Detalhes do grupo" })).toBeInTheDocument();
    // The group endpoint is used, never the channel one.
    expect(mockFetchGroupDetails).toHaveBeenCalledWith(
      groupConversationId,
      expect.any(AbortSignal),
    );
    expect(mockFetchChannelDetails).not.toHaveBeenCalled();
    expect(mockFetchChannelAttachments).toHaveBeenCalledWith(
      { kind: "dm", id: groupConversationId },
      expect.any(Number),
      expect.any(AbortSignal),
    );
  });

  it("does not lend the group's control or endpoint to a 1:1 DM", async () => {
    mockFetchDMMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderDMWithContext(directConversationId);
    await screen.findByTestId("chat-msg-bubble");

    // A 1:1 has its own control and its own endpoint (issue #443); what it must
    // never do is borrow the group's vocabulary or read the group projection.
    expect(screen.queryByRole("button", { name: "Detalhes do grupo" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Detalhes do canal" })).not.toBeInTheDocument();
    expect(mockFetchGroupDetails).not.toHaveBeenCalled();
  });

  it("closes from the panel and returns focus to the header control", async () => {
    mockFetchDMMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderDMWithContext(groupConversationId);
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(groupToggle());
    await screen.findByTestId("chat-conversation-details");

    await userEvent.click(screen.getByRole("button", { name: "Fechar detalhes do grupo" }));

    expect(screen.queryByTestId("chat-conversation-details")).not.toBeInTheDocument();
    expect(groupToggle()).toHaveFocus();
  });

  it("does not remount the conversation or lose a typed draft", async () => {
    mockFetchDMMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderDMWithContext(groupConversationId);
    await screen.findByTestId("chat-msg-bubble");

    const editor = screen.getByTestId("chat-composer-input");
    await fillEditor(editor, "rascunho do grupo");
    const listBefore = screen.getByRole("log", { name: "Mensagens" });
    const messageRequestsBefore = mockFetchDMMessages.mock.calls.length;

    await userEvent.click(groupToggle());
    await screen.findByTestId("chat-conversation-details");
    await userEvent.click(groupToggle());

    expect(screen.getByRole("log", { name: "Mensagens" })).toBe(listBefore);
    expect(screen.getByTestId("chat-composer-input")).toHaveTextContent("rascunho do grupo");
    expect(mockFetchDMMessages.mock.calls.length).toBe(messageRequestsBefore);
  });

  it("shows the same pinned message in the bar and in the panel", async () => {
    mockFetchDMMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    mockFetchPins.mockResolvedValue([
      {
        message: makeMessage({ id: "m-old", senderDisplayName: "Ana", bodyText: "pin antigo" }),
        pinnedByUserId: "u1",
        pinnedAt: "2026-07-15T10:00:00.000Z",
      },
      {
        message: makeMessage({ id: "m-new", senderDisplayName: "Bruno", bodyText: "pin recente" }),
        pinnedByUserId: "u2",
        pinnedAt: "2026-07-15T12:00:00.000Z",
      },
    ]);
    renderDMWithContext(groupConversationId);
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(groupToggle());

    // One usePins instance shared by both surfaces: the bar's latest pin, the
    // panel's collection (issue #896).
    const bar = await screen.findByTestId("chat-pins");
    const list = await screen.findByRole("list", { name: "Mensagens fixadas" });
    expect(bar).toHaveTextContent("pin recente");
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(list).toHaveTextContent("pin recente");
  });

  it("keeps the group section rendered when only the files request fails", async () => {
    mockFetchDMMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    mockFetchChannelAttachments.mockRejectedValue(new Error("file-service indisponível"));
    renderDMWithContext(groupConversationId);
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(groupToggle());

    expect(await screen.findByText("Não foi possível carregar os arquivos.")).toBeInTheDocument();
    // The group's own metadata survives a file-service failure.
    expect(screen.getByTestId("chat-details-group-name")).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Participantes do grupo" })).toBeInTheDocument();
  });
});

// ── Alternância entre canal e grupo (issue #441) ─────────────────────────────

/**
 * Renders a shell that can navigate between a channel and a group without
 * remounting ChatMessageArea, which is what makes "the panel stays open and its
 * content follows the conversation" observable.
 */
function renderCrossTypeSwitcher(currentUserId = "me-123") {
  function Switcher() {
    const navigate = useNavigate();
    return (
      <>
        <button type="button" onClick={() => navigate(`/chat/dm/${groupConversationId}`)}>
          ir para o grupo
        </button>
        <ParentWithContext
          ctx={{
            currentUserId,
            workspaceId: "workspace-1",
            channels: [],
            dms: [
              { id: groupConversationId, type: "group", name: "Time de Infra", participants: [] },
            ],
          }}
        />
      </>
    );
  }
  return render(
    <MemoryRouter initialEntries={["/chat/channel/geral"]}>
      <Routes>
        <Route path="/chat" element={<Switcher />}>
          <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
          <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe("ChatMessageArea — alternância canal ↔ grupo (#441)", () => {
  it("switches vocabulary and data when moving from a channel to a group", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    mockFetchDMMessages.mockResolvedValue(messagePage([makeMessage({ id: "m2" })]));
    renderCrossTypeSwitcher();
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(screen.getByRole("button", { name: "Detalhes do canal" }));
    expect(await screen.findByText("Membro de geral")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Detalhes do canal" })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "ir para o grupo" }));

    // The panel stays open and now describes the group, with no channel-only
    // wording left behind from the previous conversation.
    expect(await screen.findByRole("heading", { name: "Detalhes do grupo" })).toBeInTheDocument();
    expect(await screen.findByText(`Participante de ${groupConversationId}`)).toBeInTheDocument();
    expect(screen.queryByText("Membro de geral")).not.toBeInTheDocument();
    expect(screen.queryByText(/Canal público/)).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /Membros online/ })).not.toBeInTheDocument();
  });

  it("ignores a late channel answer that resolves after the switch to a group", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    mockFetchDMMessages.mockResolvedValue(messagePage([makeMessage({ id: "m2" })]));
    let resolveChannel: (value: ReturnType<typeof channelDetailsFor>) => void = () => {};
    mockFetchChannelDetails.mockImplementationOnce(
      () =>
        new Promise<ReturnType<typeof channelDetailsFor>>((resolve) => {
          resolveChannel = resolve;
        }),
    );

    renderCrossTypeSwitcher();
    await screen.findByTestId("chat-msg-bubble");
    await userEvent.click(screen.getByRole("button", { name: "Detalhes do canal" }));

    await userEvent.click(screen.getByRole("button", { name: "ir para o grupo" }));
    expect(await screen.findByRole("heading", { name: "Detalhes do grupo" })).toBeInTheDocument();

    // The abandoned channel finally answers. Its members must not appear under
    // the group's heading.
    await act(async () => {
      resolveChannel(channelDetailsFor("geral"));
    });

    expect(screen.getByRole("heading", { name: "Detalhes do grupo" })).toBeInTheDocument();
    expect(screen.queryByText("Membro de geral")).not.toBeInTheDocument();
    expect(screen.queryByText(/Canal público/)).not.toBeInTheDocument();
  });
});

// ── Painel de perfil da DM 1:1 (issue #443) ──────────────────────────────────

function profileToggle() {
  return screen.getByRole("button", { name: "Abrir perfil de Juliane" });
}

describe("ChatMessageArea — painel de perfil da DM 1:1 (#443)", () => {
  it("offers a profile control named after the other person", async () => {
    mockFetchDMMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderDMWithContext(directConversationId);
    await screen.findByTestId("chat-msg-bubble");

    const toggle = profileToggle();
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    await userEvent.click(toggle);

    const panel = await screen.findByTestId("chat-conversation-details");
    expect(panel).toHaveAttribute("data-conversation-kind", "direct");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle.getAttribute("aria-controls")).toBe(panel.id);
    expect(screen.getByRole("heading", { name: "Perfil" })).toBeInTheDocument();

    // The profile endpoint, named after the conversation and nothing else.
    expect(mockFetchDirectProfile).toHaveBeenCalledWith(
      directConversationId,
      expect.any(AbortSignal),
    );
    expect(mockFetchGroupDetails).not.toHaveBeenCalled();
    expect(mockFetchChannelDetails).not.toHaveBeenCalled();
    // A profile has no files section, so file-service is never asked.
    expect(mockFetchChannelAttachments).not.toHaveBeenCalled();
  });

  it("names the control after the conversation when no counterpart is known", async () => {
    mockFetchDMMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderDMWithContext(directConversationId, "me-123", { withCounterpart: false });
    await screen.findByTestId("chat-msg-bubble");

    // A legacy DM whose counterpart the sidebar could not resolve still gets a
    // usable accessible name — never a blank one and never an ID.
    expect(screen.getByRole("button", { name: "Abrir perfil da conversa" })).toBeInTheDocument();
  });

  it("shows the profile of the other participant, not the viewer", async () => {
    mockFetchDMMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderDMWithContext(directConversationId);
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(profileToggle());

    const name = await screen.findByTestId("chat-details-profile-name");
    expect(name).toHaveTextContent(`Perfil de ${directConversationId}`);
    // The panel renders what the server resolved; the viewer's own id never
    // appears as the subject of the card.
    expect(name).not.toHaveTextContent("me-123");
  });

  it("shows no group or channel section in a 1:1", async () => {
    mockFetchDMMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderDMWithContext(directConversationId);
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(profileToggle());
    await screen.findByTestId("chat-details-profile-name");

    expect(screen.queryByRole("heading", { name: /Participantes/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /Membros online/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Arquivos recentes" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("chat-details-group-name")).not.toBeInTheDocument();
  });

  it("closes from the panel and returns focus to the header control", async () => {
    mockFetchDMMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderDMWithContext(directConversationId);
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(profileToggle());
    await screen.findByTestId("chat-conversation-details");

    await userEvent.click(screen.getByRole("button", { name: "Fechar perfil" }));

    expect(screen.queryByTestId("chat-conversation-details")).not.toBeInTheDocument();
    expect(profileToggle()).toHaveFocus();
  });

  it("does not remount the conversation or lose a typed draft", async () => {
    mockFetchDMMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderDMWithContext(directConversationId);
    await screen.findByTestId("chat-msg-bubble");

    const editor = screen.getByTestId("chat-composer-input");
    await fillEditor(editor, "rascunho da DM");
    const listBefore = screen.getByRole("log", { name: "Mensagens" });
    const messageRequestsBefore = mockFetchDMMessages.mock.calls.length;

    await userEvent.click(profileToggle());
    await screen.findByTestId("chat-conversation-details");
    await userEvent.click(profileToggle());

    // Opening the panel is a layout change, not a navigation: nothing here is
    // remounted, so the message list, the draft and the subscription survive.
    expect(screen.getByRole("log", { name: "Mensagens" })).toBe(listBefore);
    expect(screen.getByTestId("chat-composer-input")).toHaveTextContent("rascunho da DM");
    expect(mockFetchDMMessages.mock.calls.length).toBe(messageRequestsBefore);
  });

  it("shows an error state when the profile is refused", async () => {
    mockFetchDMMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    mockFetchDirectProfile.mockRejectedValue(new Error("404"));
    renderDMWithContext(directConversationId);
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(profileToggle());

    expect(await screen.findByText("Não foi possível carregar o perfil.")).toBeInTheDocument();
    // A refusal is never rendered as a person with no attributes.
    expect(screen.queryByTestId("chat-details-profile-meta")).not.toBeInTheDocument();
  });
});

const secondDirectConversationId = "dm-marcos";

/**
 * A shell that navigates between two 1:1 DMs in place, which is what makes
 * "the panel stayed open and its content followed the conversation" observable.
 */
function renderDirectSwitcher(currentUserId = "me-123") {
  function Switcher() {
    const navigate = useNavigate();
    return (
      <>
        <button type="button" onClick={() => navigate(`/chat/dm/${secondDirectConversationId}`)}>
          ir para a outra DM
        </button>
        <ParentWithContext
          ctx={{
            currentUserId,
            workspaceId: "workspace-1",
            channels: [],
            dms: [
              {
                id: directConversationId,
                type: "1:1",
                name: "Juliane",
                participants: [],
                counterpart: { userId: "juliane-1", displayName: "Juliane" },
              },
              {
                id: secondDirectConversationId,
                type: "1:1",
                name: "Marcos",
                participants: [],
                counterpart: { userId: "marcos-1", displayName: "Marcos" },
              },
            ],
          }}
        />
      </>
    );
  }
  return render(
    <MemoryRouter initialEntries={[`/chat/dm/${directConversationId}`]}>
      <Routes>
        <Route path="/chat" element={<Switcher />}>
          <Route path="dm/:id" element={<ChatMessageArea kind="dm" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe("ChatMessageArea — resposta divergente do perfil (#443)", () => {
  it("shows the error state and no identity when the server answers for another conversation", async () => {
    mockFetchDMMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    // What the real client does when conversation_id does not match the request:
    // it rejects rather than rendering whoever came back.
    mockFetchDirectProfile.mockRejectedValue(
      new ApiRequestError(
        200,
        "invalid_response",
        "Invalid direct profile response: conversation_id does not match the requested conversation",
      ),
    );
    renderDMWithContext(directConversationId);
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(profileToggle());

    expect(await screen.findByText("Não foi possível carregar o perfil.")).toBeInTheDocument();
    // Not a single attribute of the wrong person may reach the panel.
    expect(screen.queryByTestId("chat-details-profile-name")).not.toBeInTheDocument();
    expect(screen.queryByTestId("chat-details-profile-meta")).not.toBeInTheDocument();
    expect(screen.queryByText(/@nic\.test/)).not.toBeInTheDocument();
  });

  it("clears the previous DM's profile when the next one violates the contract", async () => {
    mockFetchDMMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderDirectSwitcher();
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(profileToggle());
    expect(await screen.findByTestId("chat-details-profile-name")).toHaveTextContent(
      `Perfil de ${directConversationId}`,
    );

    // The panel stays open across the switch, so a stale card is exactly the
    // failure mode: the previous person must be gone even though the new
    // response is unusable.
    mockFetchDirectProfile.mockRejectedValue(
      new ApiRequestError(200, "invalid_response", "Invalid direct profile response: kind"),
    );
    await userEvent.click(screen.getByRole("button", { name: "ir para a outra DM" }));

    expect(await screen.findByText("Não foi possível carregar o perfil.")).toBeInTheDocument();
    expect(screen.queryByText(`Perfil de ${directConversationId}`)).not.toBeInTheDocument();
    expect(screen.queryByText(`${directConversationId}@nic.test`)).not.toBeInTheDocument();
    expect(screen.queryByTestId("chat-details-profile-meta")).not.toBeInTheDocument();
  });
});

describe("ChatMessageArea — ação indisponível do perfil por teclado (#443)", () => {
  it("reaches 'Ver perfil completo' by keyboard and activating it changes nothing", async () => {
    mockFetchDMMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderDMWithContext(directConversationId);
    await screen.findByTestId("chat-msg-bubble");

    const editor = screen.getByTestId("chat-composer-input");
    await fillEditor(editor, "rascunho que não pode sumir");
    const listBefore = screen.getByRole("log", { name: "Mensagens" });
    const messageRequestsBefore = mockFetchDMMessages.mock.calls.length;

    // Opened from the keyboard, as someone who never touches a mouse would.
    const toggle = profileToggle();
    toggle.focus();
    await userEvent.keyboard("{Enter}");

    const panel = await screen.findByTestId("chat-conversation-details");
    const close = screen.getByRole("button", { name: "Fechar perfil" });
    expect(close).toHaveFocus();
    await screen.findByTestId("chat-details-profile-name");

    // The action must be on the real tab path out of the close button.
    const action = screen.getByRole("button", { name: "Ver perfil completo" });
    for (let stop = 0; stop < 20 && document.activeElement !== action; stop += 1) {
      await userEvent.tab();
    }
    expect(action).toHaveFocus();
    expect(action).toHaveAttribute("aria-disabled", "true");
    expect(action).not.toBeDisabled();
    expect(action).toHaveAccessibleDescription(
      "O perfil completo de outros usuários ainda não está disponível nesta versão.",
    );

    const pathBefore = window.location.pathname;
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(" ");

    // Nothing happened: no route change, no dialog, and the conversation under
    // the panel was never remounted.
    expect(window.location.pathname).toBe(pathBefore);
    expect(panel).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("log", { name: "Mensagens" })).toBe(listBefore);
    expect(screen.getByTestId("chat-composer-input")).toHaveTextContent(
      "rascunho que não pode sumir",
    );
    expect(mockFetchDMMessages.mock.calls.length).toBe(messageRequestsBefore);

    // And the panel still closes normally, returning focus to its opener.
    await userEvent.click(screen.getByRole("button", { name: "Fechar perfil" }));
    expect(screen.queryByTestId("chat-conversation-details")).not.toBeInTheDocument();
    expect(profileToggle()).toHaveFocus();
  });
});

// ── RF-21 link safety, end to end through the real message area (issue #135) ──
//
// The unit tests around MessageBubble prove the rendering rules; these prove the
// rules survive the whole stack a reader actually goes through — the API mapper,
// useMessages, the list, the bubble. That is what "reload keeps the warning and
// the link" means in practice: nothing here fires a realtime event, it is simply
// a fresh load of the conversation.
describe("ChatMessageArea — RF-21 link safety", () => {
  const linkURL = "https://example.test/artigo";
  const linkEntity = (overrides: Partial<MessageLink> = {}): MessageLink => ({
    ordinal: 0,
    targetKey: "key-artigo",
    text: linkURL,
    url: linkURL,
    hostname: "example.test",
    safety: "safe",
    click: "direct",
    href: linkURL,
    updatedAt: "2026-08-18T12:00:00Z",
    ...overrides,
  });
  const unknownEntity = () => linkEntity({ safety: "unknown", click: "interstitial", href: "" });
  const blockedEntity = () =>
    linkEntity({ text: "", url: "", hostname: "", safety: "malicious", click: "none", href: "" });
  const unverifiedButton = () =>
    screen.findByRole("button", { name: `${linkURL} — Link não verificado` });

  beforeEach(() => {
    mockFetchAllowedReactionEmojis.mockResolvedValue([]);
    mockFetchPins.mockResolvedValue([]);
    mockFetchChannelAttachments.mockResolvedValue([]);
  });

  it("keeps an unverified link as an interstitial across a reload", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "msg-unverified",
          bodyText: `veja ${linkURL} depois`,
          bodyFormat: "v2",
          linkSafetyState: "inconclusive",
          links: [unknownEntity()],
        }),
      ]),
    );

    renderChannelArea();

    // Not an anchor: a button that opens the interstitial, with the real host.
    const button = await unverifiedButton();
    expect(screen.queryByRole("link", { name: linkURL })).not.toBeInTheDocument();
    expect(screen.queryByTestId("chat-message-link-unverified")).not.toBeInTheDocument();
    fireEvent.click(button);
    expect(screen.getByTestId("chat-link-interstitial-host")).toHaveTextContent("example.test");
    const open = screen.getByRole("link", { name: "Abrir mesmo assim" });
    expect(open).toHaveAttribute("href", linkURL);
    expect(open).toHaveAttribute("target", "_blank");
    expect(open.getAttribute("rel")).toContain("noopener");
    expect(open.getAttribute("rel")).toContain("noreferrer");
  });

  it("withdraws a malicious link after reconnect recovers a missed event", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "msg-unverified",
          bodyText: `abra ${linkURL} agora`,
          bodyFormat: "v2",
          linkSafetyState: "inconclusive",
          links: [unknownEntity()],
        }),
      ]),
    );
    mockFetchChannelMessageSecuritySnapshots.mockResolvedValueOnce([
      {
        messageId: "msg-unverified",
        available: true,
        status: "active",
        linkSafetyState: "malicious",
        updatedAt: "2099-08-18T12:00:00Z",
        links: [blockedEntity()],
      },
    ]);
    // The authoritative re-read answers with the redacted body.
    mockFetchChannelMessage.mockResolvedValue(
      makeMessage({
        id: "msg-unverified",
        bodyText: "abra \uFFFC agora",
        bodyFormat: "v2",
        linkSafetyState: "malicious",
        updatedAt: "2099-08-18T12:00:00Z",
        links: [blockedEntity()],
      }),
    );
    renderChannelArea();
    expect(await unverifiedButton()).toBeInTheDocument();

    act(() =>
      wsMockState.capturedSubscribed?.({
        type: "subscribed",
        operation: "subscribe",
        target_type: "channel",
        target_id: "geral",
      }),
    );

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: `${linkURL} — Link não verificado` })).toBeNull(),
    );
    await waitFor(() =>
      expect(screen.getByText("Link bloqueado por segurança")).toBeInTheDocument(),
    );
    expect(screen.queryByText(new RegExp(linkURL.replace(/[/.?]/g, "\\$&")))).toBeNull();
    // The rest of the text is preserved: only the span was withheld.
    expect(screen.getByTestId("chat-msg-bubble")).toHaveTextContent("abra");
    expect(screen.getByTestId("chat-msg-bubble")).toHaveTextContent("agora");
    expect(mockFetchChannelMessageSecuritySnapshots).toHaveBeenCalledWith(
      "geral",
      ["msg-unverified"],
      expect.any(AbortSignal),
    );
  });

  it("turns an unverified link into an anchor after an offline clearance", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "msg-unverified",
          bodyText: linkURL,
          bodyFormat: "v2",
          linkSafetyState: "inconclusive",
          links: [unknownEntity()],
        }),
      ]),
    );
    mockFetchChannelMessageSecuritySnapshots.mockResolvedValueOnce([
      {
        messageId: "msg-unverified",
        available: true,
        status: "active",
        linkSafetyState: "safe",
        updatedAt: "2099-08-18T12:00:00Z",
        links: [linkEntity({ updatedAt: "2099-08-18T12:00:00Z" })],
      },
    ]);
    renderChannelArea();
    expect(await unverifiedButton()).toBeInTheDocument();

    act(() =>
      wsMockState.capturedSubscribed?.({
        type: "subscribed",
        operation: "subscribe",
        target_type: "channel",
        target_id: "geral",
      }),
    );

    expect(await screen.findByRole("link", { name: linkURL })).toHaveAttribute("href", linkURL);
    expect(screen.queryByRole("button", { name: `${linkURL} — Link não verificado` })).toBeNull();
  });

  it("applies a realtime per-link update, and ignores a stale one", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "msg-pending",
          bodyText: linkURL,
          bodyFormat: "v2",
          links: [
            linkEntity({
              safety: "pending",
              click: "none",
              href: "",
              updatedAt: "2026-08-18T12:00:00Z",
            }),
          ],
        }),
      ]),
    );
    renderChannelArea();
    await screen.findByTestId("chat-msg-bubble");
    expect(screen.queryByRole("link", { name: linkURL })).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Verificando segurança do link…");

    const wire = (safety: string, click: string, href: string, updatedAt: string) =>
      act(() =>
        wsMockState.capturedWSLinkUpdated?.({
          type: "message.link_updated",
          target_type: "channel",
          target_id: "geral",
          message_id: "msg-pending",
          link_update: {
            message_id: "msg-pending",
            link: {
              ordinal: 0,
              target_key: "key-artigo",
              url: linkURL,
              hostname: "example.test",
              safety,
              click,
              href,
              updated_at: updatedAt,
            },
          },
        }),
      );

    wire("safe", "direct", linkURL, "2026-08-18T12:05:00Z");
    expect(await screen.findByRole("link", { name: linkURL })).toHaveAttribute("href", linkURL);

    // An older event must not undo a newer state.
    wire("pending", "none", "", "2026-08-18T12:01:00Z");
    expect(screen.getByRole("link", { name: linkURL })).toBeInTheDocument();

    // A revocation: the anchor goes, the interstitial takes its place.
    wire("unknown", "interstitial", "", "2026-08-18T12:06:00Z");
    expect(await unverifiedButton()).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: linkURL })).toBeNull();
  });

  it("re-reads the message when a realtime update condemns a link", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "msg-safe",
          bodyText: `veja ${linkURL}`,
          bodyFormat: "v2",
          linkSafetyState: "safe",
          links: [linkEntity()],
        }),
      ]),
    );
    mockFetchChannelMessage.mockResolvedValue(
      makeMessage({
        id: "msg-safe",
        bodyText: "veja \uFFFC",
        bodyFormat: "v2",
        linkSafetyState: "malicious",
        updatedAt: "2026-08-18T12:10:00Z",
        links: [blockedEntity()],
      }),
    );
    renderChannelArea();
    expect(await screen.findByRole("link", { name: linkURL })).toBeInTheDocument();

    act(() =>
      wsMockState.capturedWSLinkUpdated?.({
        type: "message.link_updated",
        target_type: "channel",
        target_id: "geral",
        message_id: "msg-safe",
        link_update: {
          message_id: "msg-safe",
          link: {
            ordinal: 0,
            target_key: "key-artigo",
            safety: "malicious",
            click: "none",
            updated_at: "2026-08-18T12:10:00Z",
          },
        },
      }),
    );

    await waitFor(() => expect(screen.queryByRole("link", { name: linkURL })).toBeNull());
    expect(await screen.findByText("Link bloqueado por segurança")).toBeInTheDocument();
    expect(mockFetchChannelMessage).toHaveBeenCalledWith("geral", "msg-safe", expect.anything());
  });

  /** One realtime per-link update on the wire, as the server sends it. */
  const wireLinkUpdate = (
    messageId: string,
    link: Record<string, unknown>,
    targetKey = "key-artigo",
  ) =>
    act(() =>
      wsMockState.capturedWSLinkUpdated?.({
        type: "message.link_updated",
        target_type: "channel",
        target_id: "geral",
        message_id: messageId,
        link_update: {
          message_id: messageId,
          link: { ordinal: 0, target_key: targetKey, hostname: "example.test", ...link },
        },
      }),
    );
  const safeOnWire = (updatedAt: string) => ({
    url: linkURL,
    safety: "safe",
    click: "direct",
    href: linkURL,
    updated_at: updatedAt,
  });

  it("restores a blocked link when a realtime update releases it, without a reload", async () => {
    // The occurrence was condemned and redacted; its URL is gone from the
    // client. The release is matched by the target's identity, and the body
    // the server withheld comes back through one authoritative re-read of the
    // message — never a reload of the conversation.
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "msg-blocked",
          bodyText: "veja \uFFFC agora",
          bodyFormat: "v2",
          linkSafetyState: "malicious",
          links: [blockedEntity()],
        }),
      ]),
    );
    mockFetchChannelMessage.mockResolvedValue(
      makeMessage({
        id: "msg-blocked",
        bodyText: `veja ${linkURL} agora`,
        bodyFormat: "v2",
        linkSafetyState: "safe",
        updatedAt: "2026-08-18T12:20:00Z",
        links: [linkEntity({ updatedAt: "2026-08-18T12:20:00Z" })],
      }),
    );
    renderChannelArea();
    expect(await screen.findByText("Link bloqueado por segurança")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: linkURL })).toBeNull();

    wireLinkUpdate("msg-blocked", safeOnWire("2026-08-18T12:20:00Z"));

    expect(await screen.findByRole("link", { name: linkURL })).toHaveAttribute("href", linkURL);
    expect(screen.queryByText("Link bloqueado por segurança")).toBeNull();
    expect(screen.getByTestId("chat-msg-bubble")).toHaveTextContent("veja");
    expect(screen.getByTestId("chat-msg-bubble")).toHaveTextContent("agora");
    expect(mockFetchChannelMessage).toHaveBeenCalledWith("geral", "msg-blocked", expect.anything());
    expect(mockFetchChannelMessages).toHaveBeenCalledTimes(1);
  });

  it("does not release a blocked link on a release older than the condemnation", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "msg-blocked",
          bodyText: "veja \uFFFC agora",
          bodyFormat: "v2",
          linkSafetyState: "malicious",
          links: [blockedEntity()],
        }),
      ]),
    );
    renderChannelArea();
    expect(await screen.findByText("Link bloqueado por segurança")).toBeInTheDocument();

    wireLinkUpdate("msg-blocked", safeOnWire("2026-08-18T11:00:00Z"));

    expect(screen.getByText("Link bloqueado por segurança")).toBeInTheDocument();
    expect(mockFetchChannelMessage).not.toHaveBeenCalled();
  });

  it("patches every occurrence of the same target and leaves the others alone", async () => {
    const other = "https://other.test/x";
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "msg-twice",
          bodyText: `${linkURL} e ${other} e ${linkURL}`,
          bodyFormat: "v2",
          linkSafetyState: "inconclusive",
          links: [
            unknownEntity(),
            linkEntity({
              ordinal: 1,
              targetKey: "key-other",
              text: other,
              url: other,
              hostname: "other.test",
              safety: "unknown",
              click: "interstitial",
              href: "",
            }),
            { ...unknownEntity(), ordinal: 2 },
          ],
        }),
      ]),
    );
    renderChannelArea();
    expect(
      await screen.findAllByRole("button", { name: `${linkURL} — Link não verificado` }),
    ).toHaveLength(2);

    wireLinkUpdate("msg-twice", safeOnWire("2026-08-18T12:05:00Z"));

    expect(await screen.findAllByRole("link", { name: linkURL })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: `${linkURL} — Link não verificado` })).toBeNull();
    expect(
      screen.getByRole("button", { name: `${other} — Link não verificado` }),
    ).toBeInTheDocument();
  });

  it("orders realtime updates as instants, not as strings", async () => {
    // "…00Z" sorts after "…00.9Z" as a string but is the earlier instant, so an
    // update carrying it must not undo the state written at .9.
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "msg-precise",
          bodyText: linkURL,
          bodyFormat: "v2",
          linkSafetyState: "safe",
          links: [linkEntity({ updatedAt: "2026-08-18T12:00:00.9Z" })],
        }),
      ]),
    );
    renderChannelArea();
    expect(await screen.findByRole("link", { name: linkURL })).toBeInTheDocument();

    wireLinkUpdate("msg-precise", {
      url: linkURL,
      safety: "pending",
      click: "none",
      updated_at: "2026-08-18T12:00:00Z",
    });
    expect(screen.getByRole("link", { name: linkURL })).toBeInTheDocument();

    // The later instant, written with more digits, does apply.
    wireLinkUpdate("msg-precise", {
      url: linkURL,
      safety: "unknown",
      click: "interstitial",
      updated_at: "2026-08-18T12:00:00.900000001Z",
    });
    expect(await unverifiedButton()).toBeInTheDocument();
  });

  it("ignores a realtime update without a target identity", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "msg-unverified",
          bodyText: linkURL,
          bodyFormat: "v2",
          linkSafetyState: "inconclusive",
          links: [unknownEntity()],
        }),
      ]),
    );
    renderChannelArea();
    expect(await unverifiedButton()).toBeInTheDocument();

    wireLinkUpdate("msg-unverified", safeOnWire("2026-08-18T12:05:00Z"), "");
    expect(screen.queryByRole("link", { name: linkURL })).toBeNull();
    expect(await unverifiedButton()).toBeInTheDocument();
  });

  const reconnect = () =>
    act(() =>
      wsMockState.capturedSubscribed?.({
        type: "subscribed",
        operation: "subscribe",
        target_type: "channel",
        target_id: "geral",
      }),
    );

  it("restores a redacted body when a reconnect snapshot says the link was cleared offline", async () => {
    // Blocked while online, cleared while the socket was down: the snapshot
    // carries the verdict but not the withheld text, so the message is re-read
    // and the anchor comes back with the body — without a reload of the list.
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "msg-blocked",
          bodyText: "veja \uFFFC agora",
          bodyFormat: "v2",
          linkSafetyState: "malicious",
          updatedAt: "2026-08-18T12:00:00Z",
          links: [blockedEntity()],
        }),
      ]),
    );
    mockFetchChannelMessageSecuritySnapshots.mockResolvedValueOnce([
      {
        messageId: "msg-blocked",
        available: true,
        status: "active",
        linkSafetyState: "safe",
        updatedAt: "2026-08-18T12:30:00Z",
        links: [linkEntity({ updatedAt: "2026-08-18T12:30:00Z" })],
      },
    ]);
    mockFetchChannelMessage.mockResolvedValue(
      makeMessage({
        id: "msg-blocked",
        bodyText: `veja ${linkURL} agora`,
        bodyFormat: "v2",
        linkSafetyState: "safe",
        updatedAt: "2026-08-18T12:30:00Z",
        links: [linkEntity({ updatedAt: "2026-08-18T12:30:00Z" })],
      }),
    );
    renderChannelArea();
    expect(await screen.findByText("Link bloqueado por segurança")).toBeInTheDocument();

    reconnect();

    expect(await screen.findByRole("link", { name: linkURL })).toHaveAttribute("href", linkURL);
    expect(screen.queryByText("Link bloqueado por segurança")).toBeNull();
    expect(screen.getByTestId("chat-msg-bubble")).toHaveTextContent("veja");
    expect(screen.getByTestId("chat-msg-bubble")).toHaveTextContent("agora");
    expect(mockFetchChannelMessage).toHaveBeenCalledWith("geral", "msg-blocked", expect.anything());
    // The second listing read is the #947 catch-up, merged in place — not a reload.
    expect(mockFetchChannelMessages).toHaveBeenCalledTimes(2);
  });

  it("restores the body when the blocked link was edited away offline", async () => {
    // Case 7: the marker the condemnation left is still drawn, the server no
    // longer knows the occurrence, and only the read has the body that
    // replaced it. No anchor is invented, and the list is not reloaded.
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "msg-blocked",
          bodyText: "veja \uFFFC agora",
          bodyFormat: "v2",
          linkSafetyState: "malicious",
          updatedAt: "2026-08-18T12:00:00Z",
          links: [blockedEntity()],
        }),
      ]),
    );
    mockFetchChannelMessageSecuritySnapshots.mockResolvedValueOnce([
      {
        messageId: "msg-blocked",
        available: true,
        status: "active",
        linkSafetyState: "",
        updatedAt: "2026-08-18T12:30:00Z",
      },
    ]);
    mockFetchChannelMessage.mockResolvedValue(
      makeMessage({
        id: "msg-blocked",
        bodyText: "veja o documento agora",
        bodyFormat: "v2",
        linkSafetyState: "",
        updatedAt: "2026-08-18T12:30:00Z",
        isEdited: true,
        editCount: 1,
      }),
    );
    renderChannelArea();
    expect(await screen.findByText("Link bloqueado por segurança")).toBeInTheDocument();

    reconnect();

    await waitFor(() =>
      expect(screen.getByTestId("chat-msg-bubble")).toHaveTextContent("veja o documento agora"),
    );
    expect(screen.getByTestId("chat-msg-bubble").textContent).not.toContain("\uFFFC");
    expect(screen.queryByText("Link bloqueado por segurança")).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
    expect(mockFetchChannelMessage).toHaveBeenCalledWith("geral", "msg-blocked", expect.anything());
    // The second listing read is the #947 catch-up, merged in place — not a reload.
    expect(mockFetchChannelMessages).toHaveBeenCalledTimes(2);
  });

  it("keeps the span-level body when the aggregate condemnation arrives and the re-read fails", async () => {
    // The server has already redacted the one span; the aggregate event is a
    // compatibility projection, and a per-link event whose authoritative
    // re-read fails leaves the legitimate text exactly where it was.
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "msg-blocked",
          bodyText: "veja \uFFFC agora",
          bodyFormat: "v2",
          linkSafetyState: "",
          updatedAt: "2026-08-18T12:00:00Z",
          links: [blockedEntity()],
        }),
      ]),
    );
    mockFetchChannelMessage.mockRejectedValue(new Error("network down"));
    renderChannelArea();
    expect(await screen.findByText("Link bloqueado por segurança")).toBeInTheDocument();

    act(() =>
      wsMockState.capturedWSLinkSafetyChanged?.({
        type: "message.link_safety_changed",
        target_type: "channel",
        target_id: "geral",
        message_id: "msg-blocked",
        link_safety: {
          message_id: "msg-blocked",
          state: "malicious",
          updated_at: "2026-08-18T12:05:00Z",
        },
      }),
    );
    wireLinkUpdate("msg-blocked", {
      safety: "malicious",
      click: "none",
      updated_at: "2026-08-18T12:05:00Z",
    });

    await waitFor(() => expect(mockFetchChannelMessage).toHaveBeenCalled());
    const bubble = screen.getByTestId("chat-msg-bubble");
    expect(bubble).toHaveTextContent("veja");
    expect(bubble).toHaveTextContent("agora");
    expect(screen.getByText("Link bloqueado por segurança")).toBeInTheDocument();
    expect(screen.queryByText("Conteúdo ocultado por segurança.")).toBeNull();
    expect(bubble.textContent).not.toContain(linkURL);
  });

  it("restores a withheld quote excerpt when a reconnect snapshot clears the quoted message", async () => {
    const quoted = {
      id: "msg-parent",
      authorId: "user-parent",
      bodyText: "",
      bodyFormat: "v2" as const,
      isRemoved: false,
      deletedAt: null,
      createdAt: "2026-08-18T11:00:00Z",
      updatedAt: "2026-08-18T12:00:00Z",
      linkSafetyState: "malicious" as const,
    };
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "msg-reply",
          bodyText: "concordo",
          bodyFormat: "v2",
          updatedAt: "2026-08-18T12:00:00Z",
          quoted,
        }),
      ]),
    );
    mockFetchChannelMessageSecuritySnapshots.mockResolvedValueOnce([
      {
        messageId: "msg-reply",
        available: true,
        status: "active",
        linkSafetyState: "",
        updatedAt: "2026-08-18T12:00:00Z",
        quoted: {
          messageId: "msg-parent",
          status: "active",
          linkSafetyState: "safe",
          updatedAt: "2026-08-18T12:30:00Z",
        },
      },
    ]);
    mockFetchChannelMessage.mockResolvedValue(
      makeMessage({
        id: "msg-reply",
        bodyText: "concordo",
        bodyFormat: "v2",
        updatedAt: "2026-08-18T12:00:00Z",
        quoted: {
          ...quoted,
          bodyText: `original com ${linkURL}`,
          linkSafetyState: "safe",
          updatedAt: "2026-08-18T12:30:00Z",
        },
      }),
    );
    renderChannelArea();
    await screen.findByTestId("chat-msg-bubble");
    expect(screen.getByText("Conteúdo ocultado por segurança.")).toBeInTheDocument();

    reconnect();

    await waitFor(() =>
      expect(screen.queryByText("Conteúdo ocultado por segurança.")).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId("chat-msg-bubble")).toHaveTextContent("original com");
    expect(mockFetchChannelMessage).toHaveBeenCalledWith("geral", "msg-reply", expect.anything());
  });

  it("re-reads nothing when a reconnect snapshot only confirms what is drawn", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "msg-safe",
          bodyText: linkURL,
          bodyFormat: "v2",
          linkSafetyState: "safe",
          links: [linkEntity()],
        }),
        makeMessage({
          id: "msg-pending",
          bodyText: linkURL,
          bodyFormat: "v2",
          links: [linkEntity({ safety: "pending", click: "none", href: "" })],
        }),
      ]),
    );
    mockFetchChannelMessageSecuritySnapshots.mockResolvedValueOnce([
      {
        messageId: "msg-safe",
        available: true,
        status: "active",
        linkSafetyState: "safe",
        updatedAt: "2026-08-18T12:30:00Z",
        links: [linkEntity()],
      },
      {
        // pending -> safe: the patch is enough, nothing was withheld.
        messageId: "msg-pending",
        available: true,
        status: "active",
        linkSafetyState: "safe",
        updatedAt: "2026-08-18T12:30:00Z",
        links: [linkEntity({ updatedAt: "2026-08-18T12:30:00Z" })],
      },
    ]);
    renderChannelArea();
    expect(await screen.findByRole("link", { name: linkURL })).toBeInTheDocument();

    reconnect();

    await waitFor(() => expect(screen.getAllByRole("link", { name: linkURL })).toHaveLength(2));
    expect(mockFetchChannelMessage).not.toHaveBeenCalled();
  });

  it("drops a reconciliation that resolves after a newer one was started", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "msg-pending",
          bodyText: linkURL,
          bodyFormat: "v2",
          links: [
            linkEntity({
              safety: "pending",
              click: "none",
              href: "",
              updatedAt: "2026-08-18T12:00:00Z",
            }),
          ],
        }),
      ]),
    );
    let resolveOld: (value: MessageSecuritySnapshot[]) => void = () => {};
    const old = new Promise<MessageSecuritySnapshot[]>((resolve) => {
      resolveOld = resolve;
    });
    mockFetchChannelMessageSecuritySnapshots.mockReturnValueOnce(old).mockResolvedValueOnce([
      {
        messageId: "msg-pending",
        available: true,
        status: "active",
        linkSafetyState: "safe",
        updatedAt: "2026-08-18T12:30:00Z",
        links: [linkEntity({ updatedAt: "2026-08-18T12:30:00Z" })],
      },
    ]);
    renderChannelArea();
    await screen.findByTestId("chat-msg-bubble");

    reconnect(); // the old request, still in flight
    reconnect(); // the new one, which aborts the old
    await waitFor(() => expect(mockFetchChannelMessageSecuritySnapshots).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("link", { name: linkURL })).toBeInTheDocument();

    // The old answer arrives late, still saying pending: it must not apply.
    await act(async () => {
      resolveOld([
        {
          messageId: "msg-pending",
          available: true,
          status: "active",
          linkSafetyState: "",
          updatedAt: "2026-08-18T12:00:00Z",
          links: [
            linkEntity({
              safety: "pending",
              click: "none",
              href: "",
              updatedAt: "2026-08-18T12:00:00Z",
            }),
          ],
        },
      ]);
      await Promise.resolve();
    });
    expect(screen.getByRole("link", { name: linkURL })).toBeInTheDocument();
  });

  it.each([
    ["", "safe"],
    ["", "unknown"],
    ["safe", "unknown"],
    ["unknown", "safe"],
    ["safe", ""],
  ] as const)("renders message.updated links %s -> %s", async (before, after) => {
    const entityFor = (safety: string) =>
      safety === "safe" ? linkEntity() : safety === "unknown" ? unknownEntity() : undefined;
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "msg-updated",
          bodyText: before === "" ? "sem URL" : linkURL,
          bodyFormat: "v2",
          ...(entityFor(before) ? { links: [entityFor(before)!] } : {}),
        }),
      ]),
    );
    renderChannelArea();
    await screen.findByTestId("chat-msg-bubble");

    const wireLink = entityFor(after);
    act(() =>
      wsMockState.capturedWSMessageUpdated?.({
        type: "message.updated",
        target_type: "channel",
        target_id: "geral",
        message_update: {
          message_id: "msg-updated",
          channel_id: "geral",
          body: after === "" ? "sem URL" : linkURL,
          body_format: "v2",
          edited_at: "2026-08-18T12:00:00Z",
          edit_count: 1,
          is_edited: true,
          link_safety_state: after === "unknown" ? "inconclusive" : after,
          ...(wireLink
            ? {
                links: [
                  {
                    ordinal: 0,
                    target_key: "key-artigo",
                    text: linkURL,
                    url: linkURL,
                    hostname: "example.test",
                    safety: wireLink.safety,
                    click: wireLink.click,
                    href: wireLink.href,
                    updated_at: wireLink.updatedAt,
                  },
                ],
              }
            : {}),
        },
      }),
    );

    if (after === "safe") {
      expect(await screen.findByRole("link", { name: linkURL })).toHaveAttribute("href", linkURL);
    } else {
      await waitFor(() => expect(screen.queryByRole("link", { name: linkURL })).toBeNull());
    }
    if (after === "unknown") {
      expect(await unverifiedButton()).toBeInTheDocument();
    } else {
      expect(screen.queryByRole("button", { name: `${linkURL} — Link não verificado` })).toBeNull();
    }
    expect(screen.queryByTestId("chat-message-link-unverified")).toBeNull();
  });

  it("renders a safe message's link as an anchor with no notice", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "msg-safe",
          bodyText: `veja ${linkURL}`,
          bodyFormat: "v2",
          linkSafetyState: "safe",
          links: [linkEntity()],
        }),
      ]),
    );

    renderChannelArea();

    expect(await screen.findByRole("link", { name: linkURL })).toHaveAttribute("href", linkURL);
    expect(screen.queryByTestId("chat-message-link-unverified")).not.toBeInTheDocument();
  });

  it("renders the blocked chip, and the rest of the text, for a condemned link", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "msg-blocked",
          bodyText: "veja \uFFFC e https://good.test/x",
          bodyFormat: "v2",
          linkSafetyState: "malicious",
          links: [
            blockedEntity(),
            linkEntity({
              ordinal: 1,
              text: "https://good.test/x",
              url: "https://good.test/x",
              href: "https://good.test/x",
              hostname: "good.test",
            }),
          ],
        }),
      ]),
    );

    renderChannelArea();

    expect(await screen.findByText("Link bloqueado por segurança")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "https://good.test/x" })).toHaveAttribute(
      "href",
      "https://good.test/x",
    );
    expect(screen.queryByRole("link", { name: linkURL })).not.toBeInTheDocument();
    expect(
      screen.queryByText(new RegExp(linkURL.replace(/[/.?]/g, "\\$&"))),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("chat-msg-bubble")).toHaveTextContent("veja");
  });

  it("renders no link at all for a legacy condemned message", async () => {
    mockFetchChannelMessages.mockResolvedValue(
      messagePage([
        makeMessage({
          id: "msg-blocked",
          bodyText: `veja ${linkURL}`,
          bodyFormat: "v2",
          linkSafetyState: "malicious",
        }),
      ]),
    );

    renderChannelArea();

    expect(await screen.findByTestId("chat-message-link-blocked")).toHaveTextContent(
      "Este link foi bloqueado após a verificação de segurança.",
    );
    expect(screen.queryByRole("link", { name: linkURL })).not.toBeInTheDocument();
    expect(
      screen.queryByText(new RegExp(linkURL.replace(/[/.?]/g, "\\$&"))),
    ).not.toBeInTheDocument();
  });
});

// ── Renomeação inline pelo painel (issue #893) ───────────────────────────────
//
// The integration half of the inline editor: the panel is handed a rename only
// when the canonical channel list says this caller may, the mutation it calls
// is the sidebar's own, and the three surfaces converge from the one refetch
// that mutation triggers — never from the typed draft.

/**
 * Renders the message area over a canonical channel list the *mutation* moves.
 *
 * `renameChannel` mirrors useChatSidebar's: it awaits the write and then
 * refreshes the canonical list, which is what the header reads and what makes
 * the panel refetch. The details fixture is moved in the same step, exactly as
 * the server's own row would be, so nothing in the test invents a name the
 * "backend" never stored.
 */
function renderInlineRenameHost(channel: ChatOutletContext["channels"][number]) {
  const names = new Map<string, string>([[channel.id, channel.name]]);
  mockFetchChannelDetails.mockImplementation((channelId: string) =>
    Promise.resolve({
      ...channelDetailsFor(channelId),
      name: names.get(channelId) ?? `Canal ${channelId}`,
    }),
  );
  const renameChannel = vi.fn(async (channelId: string, displayName: string) => {
    names.set(channelId, displayName);
  });

  function Host() {
    const [channels, setChannels] = useState([channel]);
    const rename = async (channelId: string, displayName: string) => {
      await renameChannel(channelId, displayName);
      // The refetch the real mutation performs: the canonical list, re-read.
      setChannels((current) =>
        current.map((row) => (row.id === channelId ? { ...row, name: displayName } : row)),
      );
    };
    return (
      <ParentWithContext
        ctx={{
          currentUserId: "me-123",
          workspaceId: "workspace-1",
          channels,
          dms: [],
          renameChannel: rename,
        }}
      />
    );
  }

  render(
    <MemoryRouter initialEntries={[`/chat/channel/${channel.id}`]}>
      <Routes>
        <Route path="/chat" element={<Host />}>
          <Route path="channel/:id" element={<ChatMessageArea kind="channel" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
  return { renameChannel };
}

describe("ChatMessageArea — renomeação inline pelo painel (#893)", () => {
  it("renames from the panel and converges the panel and the header without a reload", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    const { renameChannel } = renderInlineRenameHost({
      ...namedChannel("geral", "Geral"),
      canRename: true,
    });
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(detailsToggle());
    const panel = await screen.findByTestId("chat-conversation-details");
    await within(panel).findByTestId("chat-details-channel-name");

    await userEvent.click(within(panel).getByRole("button", { name: "Renomear canal" }));
    const field = within(panel).getByRole("textbox", { name: "Nome do canal" });
    await userEvent.clear(field);
    await userEvent.type(field, "Plataforma{Enter}");

    // The sidebar's own mutation, with the route's id — not a second endpoint.
    await waitFor(() => expect(renameChannel).toHaveBeenCalledWith("geral", "Plataforma"));
    // The header reads the canonical list; the panel refetched its own row.
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Plataforma"),
    );
    await waitFor(() =>
      expect(within(panel).getByTestId("chat-details-channel-name")).toHaveTextContent(
        "Plataforma",
      ),
    );
    // The panel never unmounted and the editor closed: the edit happened in
    // place, with no modal and no remount of the conversation.
    expect(screen.getByTestId("chat-conversation-details")).toBe(panel);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(within(panel).queryByRole("textbox", { name: "Nome do canal" })).not.toBeInTheDocument();
  });

  // ── CQ-893-03: one rename, one reconciliation ───────────────────────────
  //
  // There used to be two reconciliation paths for the same fact. The editor
  // asked the panel to reload on success, *and* the canonical name moving
  // asked it again through useReloadOnRename — so one local rename issued two
  // GET /details on top of the panel's opening read. useConversationDetails
  // aborts the earlier of the two, which hides the cost without removing it.
  //
  // The opening read is counted separately from the reconciliation on purpose:
  // what the fix is about is how many refetches the *rename* causes.
  it("causes exactly one details refetch for one local rename", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderInlineRenameHost({ ...namedChannel("geral", "Geral"), canRename: true });
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(detailsToggle());
    const panel = await screen.findByTestId("chat-conversation-details");
    await within(panel).findByTestId("chat-details-channel-name");
    // The panel's opening read, and nothing else yet.
    await waitFor(() => expect(detailsRequestsFor("geral")).toBe(1));

    await userEvent.click(within(panel).getByRole("button", { name: "Renomear canal" }));
    const field = within(panel).getByRole("textbox", { name: "Nome do canal" });
    await userEvent.clear(field);
    await userEvent.type(field, "Plataforma{Enter}");

    await waitFor(() =>
      expect(within(panel).getByTestId("chat-details-channel-name")).toHaveTextContent(
        "Plataforma",
      ),
    );
    // One reconciliation on top of the opening read. Two would be the bug.
    expect(detailsRequestsFor("geral")).toBe(2);

    // And it settles there: a reload replaces details.data.name, and if that
    // were what the watcher observed it would ask for another reload, forever.
    // It observes the canonical name instead, so there is no cycle.
    await act(async () => {
      await Promise.resolve();
    });
    expect(detailsRequestsFor("geral")).toBe(2);
  });

  // A confirmation that changes nothing sends nothing, so the canonical name
  // never moves and there is nothing to reconcile.
  it("refetches nothing when the confirmed name is the one already persisted", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    const { renameChannel } = renderInlineRenameHost({
      ...namedChannel("geral", "Geral"),
      canRename: true,
    });
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(detailsToggle());
    const panel = await screen.findByTestId("chat-conversation-details");
    const persisted = within(panel).getByTestId("chat-details-channel-name").textContent ?? "";
    await waitFor(() => expect(detailsRequestsFor("geral")).toBe(1));

    await userEvent.click(within(panel).getByRole("button", { name: "Renomear canal" }));
    const field = within(panel).getByRole("textbox", { name: "Nome do canal" });
    await userEvent.clear(field);
    await userEvent.type(field, `  ${persisted}  {Enter}`);

    expect(renameChannel).not.toHaveBeenCalled();
    expect(detailsRequestsFor("geral")).toBe(1);
  });

  // The capability is the server's, carried by the canonical list. Absent is
  // read as "no", and the panel simply has no control.
  it("offers no rename when the canonical list withholds the capability", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderInlineRenameHost(namedChannel("geral", "Geral"));
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(detailsToggle());
    const panel = await screen.findByTestId("chat-conversation-details");
    await within(panel).findByTestId("chat-details-channel-name");

    expect(within(panel).queryByRole("button", { name: "Renomear canal" })).not.toBeInTheDocument();
  });

  // The workspace's general channel, by its structural flag alone. The backend
  // refuses a rename of it regardless; the panel does not offer one.
  it("offers no rename on the general channel even when the capability is set", async () => {
    mockFetchChannelMessages.mockResolvedValue(messagePage([makeMessage({ id: "m1" })]));
    renderInlineRenameHost({
      ...namedChannel("geral", "Geral"),
      canRename: true,
      isGeneral: true,
    });
    await screen.findByTestId("chat-msg-bubble");

    await userEvent.click(detailsToggle());
    const panel = await screen.findByTestId("chat-conversation-details");
    await within(panel).findByTestId("chat-details-channel-name");

    expect(within(panel).queryByRole("button", { name: "Renomear canal" })).not.toBeInTheDocument();
  });
});
