import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import {
  Outlet,
  useLocation,
  useMatch,
  useNavigate,
  useNavigationType,
  type NavigateFunction,
  type NavigationType,
} from "react-router";

import "./AppShell.css";
import { restoreOpenerFocus } from "./restoreOpenerFocus";
import MeetingCallActions from "../meetings/MeetingCallActions";
import MeetingDetailsProvider from "../meetings/MeetingDetailsProvider";
import MeetingSchedulingProvider from "../meetings/MeetingSchedulingProvider";
import ChatSidebar, { chatNavigationId } from "./ChatSidebar";
import InAppMessageAlert, { type InAppAlert } from "./InAppMessageAlert";
import { useNavDrawer } from "./useNavDrawer";
import SidebarDetailsPanel, { type SidebarDetailsTarget } from "./SidebarDetailsPanel";
import { conversationRenameAction } from "./conversationRename";
import type { Channel, DMConversation } from "./chatTypes";
import {
  useDirectMessageCoordinator,
  useDirectMessageError,
  type DirectMessageCoordinator,
} from "./directMessage";
import { useChatSidebar } from "./useChatSidebar";
import { isReturnSurface, useConversationBack } from "./conversationBack";
import { useConversationDrafts, type ConversationDraftsApi } from "./useConversationDrafts";
import { clearUserViewportPersistence } from "./chatViewportPersistence";
import { clearFreshLogin, isFreshLogin, onAuthChange } from "../lib/authSession";
import { useDocumentReloadEntry } from "../lib/documentEntry";
import {
  disposeNotificationSoundPlayer,
  installNotificationSoundUnlock,
} from "../notifications/notificationSound";
import SoundUnlockNotice from "../notifications/SoundUnlockNotice";
import { createCommandRegistry } from "../commands/commandRegistry";
import { PhoneTabs } from "../redesign/PhoneTabs";
import { useBackClosesOverlay, usePhone, useSheetVeil } from "../redesign/phone";
import { useAppearance } from "../redesign/useAppearance";
import KeyboardShortcutsDialog from "../commands/KeyboardShortcutsDialog";
import { useShortcutManager } from "../commands/useShortcutManager";
import { WhatsNewHost } from "../whatsNew/WhatsNewHost";
// Last, so a phone has the final word over the parts it docks.
import "../redesign/phone.css";
import "../redesign/tablet.css";

/**
 * Resolves a row menu's target to the details panel's own vocabulary.
 *
 * The sidebar speaks the API's two kinds (channel / dm); the panel speaks three,
 * because a group and a 1:1 render differently. The discriminant is `dm.type`,
 * the server's own value, and never the name or the participant count.
 *
 * Returns null for a conversation the sidebar does not hold — a refetch may have
 * removed it between the click and this call — so nothing opens over nothing.
 */
function resolveDetailsTarget(
  kind: "channel" | "dm",
  targetId: string,
  dms: DMConversation[],
): SidebarDetailsTarget | null {
  if (kind === "channel") return { kind: "channel", id: targetId };
  const dm = dms.find((item) => item.id === targetId);
  if (!dm) return null;
  return { kind: dm.type === "group" ? "group" : "direct", id: targetId };
}

/**
 * Whether the conversation a details panel is open for is still one this user
 * has (issue #527, code review).
 *
 * Derived from the canonical sidebar collection rather than from the route: a
 * self-leave removes the row without changing the pathname, and a panel is only
 * valid while its subject is.
 */
function detailsTargetExists(
  target: SidebarDetailsTarget,
  ready: { channels: Channel[]; dms: DMConversation[] },
): boolean {
  const collection = target.kind === "channel" ? ready.channels : ready.dms;
  return collection.some((item) => item.id === target.id);
}

/**
 * The row-menu details panel's target while it is still valid, otherwise null.
 *
 * Two conditions, and both are about the target still being real. The route is
 * part of the panel's identity, so navigating away closes it with no extra
 * render pass; and the conversation must still be in the canonical list, so
 * leaving the conversation the panel is showing closes it too — the row is
 * gone, and a panel over a conversation this user can no longer see would keep
 * polling for details it may not have.
 */
function liveDetailsTarget<T extends SidebarDetailsTarget & { pathname: string }>(
  details: T | null,
  pathname: string,
  ready: { channels: Channel[]; dms: DMConversation[] },
): T | null {
  if (details?.pathname !== pathname) return null;
  return detailsTargetExists(details, ready) ? details : null;
}

/**
 * The canonical name of the conversation a details panel is open for
 * (issue #893, CQ-893-02).
 *
 * Read from the same canonical collection as above, so it is the name the
 * sidebar row itself renders and it moves whenever that list is refetched —
 * after this actor's own rename, after conversation.updated, after a
 * reconnect. The panel watches it to know its own projection went stale; it
 * never displays it, so this cannot become a second source of truth for a
 * name. "" for no target and for one the list no longer holds, which is inert:
 * the panel is closed in both cases.
 */
function detailsTargetName(
  target: SidebarDetailsTarget | null,
  ready: { channels: Channel[]; dms: DMConversation[] },
): string {
  if (!target) return "";
  const collection = target.kind === "channel" ? ready.channels : ready.dms;
  return collection.find((item) => item.id === target.id)?.name ?? "";
}

/**
 * Opening the global search and handing focus back when it closes (issue #550).
 *
 * The returned function opens the search. What has focus right before is
 * recorded from the DOM rather than passed in, so the sidebar button and
 * Ctrl/Cmd+K stay one command with one action. Leaving the search settles it:
 * only a history pop — Escape or the browser's back — is "closing" the search
 * and hands focus back; picking a result pushes a new entry, and focus then
 * belongs to where that result leads.
 *
 * Two decisions are taken from shell state, never from timing:
 *  - already on the search, opening again replaces the entry instead of
 *    stacking a second one, so a single Escape still leaves; the first opener
 *    is kept;
 *  - opened while the drawer is modal, the opener is inside a drawer that the
 *    navigation itself closes, so focus returns straight to the fallback — even
 *    while the drawer is still mid-transition and technically focusable.
 *
 * Both are read through a ref kept current by an effect, so the function stays
 * stable and the command registry is not rebuilt on every navigation.
 */
function useSearchOpener(
  { pathname, navigationType, navModal }: SearchShellState,
  navigate: NavigateFunction,
  fallbackRef: RefObject<HTMLElement | null>,
) {
  // `undefined` means no search is pending; `null`, one whose focus goes to the fallback.
  const openerRef = useRef<HTMLElement | null | undefined>(undefined);
  const shellRef = useRef({ pathname, navModal });
  useEffect(() => {
    shellRef.current = { pathname, navModal };
  }, [pathname, navModal]);
  useEffect(() => {
    if (pathname === SEARCH_PATH || openerRef.current === undefined) return;
    const opener = openerRef.current;
    openerRef.current = undefined;
    if (navigationType === "POP") restoreOpenerFocus(opener, fallbackRef.current);
  }, [pathname, navigationType, fallbackRef]);
  return useCallback(() => {
    const alreadyOpen = shellRef.current.pathname === SEARCH_PATH;
    if (!alreadyOpen) openerRef.current = searchOpener(shellRef.current.navModal);
    navigate(SEARCH_PATH, { replace: alreadyOpen });
  }, [navigate]);
}

interface SearchShellState {
  pathname: string;
  navigationType: NavigationType;
  navModal: boolean;
}

function searchOpener(navModal: boolean): HTMLElement | null {
  const active = document.activeElement;
  return !navModal && active instanceof HTMLElement ? active : null;
}

/**
 * A boolean as a data attribute: present and `"true"`, or absent entirely.
 *
 * Absent rather than `"false"` because that is what the CSS reads — a state
 * selector matches on the attribute existing — and because the two states of a
 * layout flag are "this mode" and "not this mode", never a third value.
 */
function dataFlag(on: boolean): "true" | undefined {
  return on ? "true" : undefined;
}

/**
 * The drawer's disclosure control (issue #467).
 *
 * A component of its own rather than three ternaries inside the shell: the
 * label, the icon and the state it reports are one decision about one control,
 * and the shell has enough to hold already.
 *
 * Only rendered as a bar below the drawer breakpoint; above it the sidebar is a
 * permanent column and this is display:none. It sits in its own grid row, above
 * the drawer rather than under it, so the control that opened the drawer stays
 * visible and focused while it is open — the disclosure pattern, with the panel
 * it controls next in DOM order. Every chat route is inside this shell, so one
 * control serves all of them instead of each surface growing its own.
 */
function ChatNavBar({
  open,
  onToggle,
  toggleRef,
}: Readonly<{
  open: boolean;
  onToggle: () => void;
  toggleRef: React.RefObject<HTMLElement | null>;
}>) {
  return (
    <div className="chat-app__nav-bar">
      <button
        ref={toggleRef as React.RefObject<HTMLButtonElement | null>}
        type="button"
        className="chat-app__nav-toggle"
        aria-controls={chatNavigationId}
        aria-expanded={open}
        // React only honours this on mount, which is the one time it can be
        // true: a drawer opened on entry after a sign-in (issue #1123). The
        // form that had focus is gone, so focus starts at the control that
        // owns the drawer, and Escape and Tab work from the first keystroke.
        autoFocus={open}
        onClick={onToggle}
        data-testid="chat-nav-toggle"
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          {open ? "close" : "menu"}
        </span>
        {open ? "Fechar conversas" : "Conversas"}
      </button>
    </div>
  );
}

/**
 * What leads to the conversation list: the drawer's toggle or, in the redesign,
 * the bottom bar (issue #1390). Inside a phone's conversation that bar is not
 * there, and the header's Back is what does it.
 */
function listControl(toggle: HTMLElement | null): HTMLElement | null {
  return toggle ?? document.querySelector<HTMLElement>(".chat-msg-area__header-back");
}

/**
 * Keeps the document itself unscrollable for as long as the chat is on screen
 * (issue #467 follow-up).
 *
 * The shell is exactly one viewport tall and clips its own content, so on a
 * correct layout the document has nothing to scroll and this changes nothing.
 * It is here because "nothing to scroll" is a property of every descendant at
 * once: an out-of-flow box whose containing block is the initial one — the
 * `.sr-only` badge that produced this bug — is not clipped by any of the
 * shell's `overflow` rules, and grows the document's scroll area from wherever
 * it happens to sit. One statement about the surface costs less than trusting
 * every future descendant to stay inside a scrollport.
 *
 * Scoped to the shell's lifetime rather than declared on `html` in a
 * stylesheet: login and admin are ordinary documents that scroll; profile
 * uses the shell's own `.profile-settings` scrollport.
 * `useLayoutEffect` so the lock and the reset land in the same frame as the
 * first paint, and the reset is instant — a smooth scroll would animate a jump
 * the user never asked for. Both run once: this is about the surface being
 * mounted, not about anything that changes while it is.
 */
function useRootScrollLock() {
  useLayoutEffect(() => {
    const { documentElement, body } = document;
    // `overflow: hidden` freezes a scroll position rather than discarding it,
    // so arriving from a scrolled route has to be normalised, not just locked.
    window.scrollTo(0, 0);
    documentElement.classList.add(ROOT_LOCK_CLASS);
    body.classList.add(ROOT_LOCK_CLASS);
    return () => {
      documentElement.classList.remove(ROOT_LOCK_CLASS);
      body.classList.remove(ROOT_LOCK_CLASS);
    };
  }, []);
}

/** Named once, because AppShell.css and ChatShell.test.tsx both spell it. */
export const ROOT_LOCK_CLASS = "chat-root-locked";

export type AppShellOutletContext = ReturnType<typeof useChatSidebar> & {
  /**
   * The per-conversation composer state (issue #769). Mounted here —
   * AppShell is the one component that survives both a channel<->dm switch
   * and a trip to /profile and back — and threaded down through
   * ChatOutletContext the same way currentUserId/channels/dms already are.
   */
  drafts: ConversationDraftsApi;
  /**
   * The one open-DM coordinator of this session (issue #895).
   *
   * Mounted here for the same reason `drafts` is — AppShell is the component
   * that survives a conversation switch and a trip to /profile — plus one this
   * flow has of its own: its in-flight registry is what stops a second request
   * for a recipient already being resolved, and the surfaces that can start one
   * (the timeline, the conversation's details panel, the sidebar's details
   * panel) are on screen *together*. One registry per surface deduplicates
   * within a surface and not between them, which is what two of them produced.
   *
   * Its identity never changes, which is the other half of why it is here: a
   * capability that were replaced whenever something became pending would
   * invalidate this context, and with it every consumer down to the message
   * rows. Pending and error are read through per-recipient subscriptions
   * instead — see `useDirectMessagePending`.
   */
  directMessage: DirectMessageCoordinator;
  /**
   * The conversation header's Back (issue #1124): the previous conversation
   * when there is one, otherwise the conversation list. True when it travels.
   * Here because the shell owns both halves of the answer — the navigation it
   * opens and the sidebar that says which conversations are still this user's.
   */
  goBack: () => boolean;
  /** Opens "Nova conversa", as the sidebar's own button does (issue #1389). */
  startConversation?: (opener: HTMLElement) => void;
};

/**
 * The one place a refused open-DM is reported (issue #895).
 *
 * At the shell rather than in either surface, because the flow is: one state
 * with two renderers produced two alerts for one failure, and the surface that
 * asked is not always the one still on screen — the sidebar's details panel can
 * be open over /profile, where there is no conversation strip at all. A
 * navigation failure belongs beside the other thing the shell announces.
 *
 * It subscribes to the error itself rather than being handed it, so a refusal
 * re-renders this line and nothing else. The shell above does not read the
 * error at all, and therefore neither does the conversation below it.
 */
function DirectMessageError({ coordinator }: { coordinator: DirectMessageCoordinator }) {
  const error = useDirectMessageError(coordinator);
  if (!error) return null;
  return (
    <p className="chat-app__dm-error" role="alert" data-testid="chat-open-dm-error">
      {error}
    </p>
  );
}

const EMPTY_CHANNELS: Channel[] = [];
const EMPTY_DMS: DMConversation[] = [];
const GLOBAL_SHORTCUT_SCOPE = ["global"] as const;
const SEARCH_PATH = "/chat/search";
/** Where a sign-in without a destination of its own lands ("/" redirects here). */
const CHAT_HOME = "/chat";

/**
 * Whether this mount of the shell is the entry straight after a sign-in with no
 * destination of its own (issue #1123).
 *
 * Two facts, both required. The sign-in flows left the in-memory mark — which a
 * reload, a new tab and a silent session recovery never do. And the route is
 * the chat's home: matched by the router rather than compared as a string, so
 * "/chat/" is the same entry as "/chat", while a deep link to a conversation,
 * the search or favourites keeps the destination it asked for.
 *
 * The mark is spent by this first entry whatever it decided. The answer is
 * only read on mount (see useNavDrawer), so it going false afterwards changes
 * nothing.
 */
function useLoginEntry(): boolean {
  const atChatHome = useMatch(CHAT_HOME) !== null;
  useEffect(clearFreshLogin, []);
  return atChatHome && isFreshLogin();
}

/** "/profile" or "/profile/..." gets the settings label; "/notifications" gets its label; everything else gets the chat one. */
function mainAriaLabel(pathname: string): string {
  if (pathname === "/profile" || pathname.startsWith("/profile/")) {
    return "Configurações da conta";
  }
  if (pathname === "/notifications" || pathname.startsWith("/notifications/")) {
    return "Central de notificações";
  }
  return "Área de mensagens";
}

/**
 * Focuses a landmark for the skip link only. A permanent tabindex would let any
 * tap on plain text move the focus there, which ends a message selection.
 */
function focusOnce(landmark: HTMLElement | null) {
  if (!landmark) return;
  landmark.tabIndex = -1;
  landmark.addEventListener("blur", () => landmark.removeAttribute("tabindex"), { once: true });
  landmark.focus();
}

export default function AppShell() {
  const { redesign } = useAppearance();
  const phone = usePhone();
  useBackClosesOverlay(phone);
  useSheetVeil(phone);
  useRootScrollLock();
  const sidebar = useChatSidebar();
  // Scoped by the authenticated user, not by workspace — the web client has
  // no workspace switcher; the server resolves workspace from the session.
  /*
    The viewer, resolved once. Three things below are about the same person —
    the draft store, the open-DM flow and the row-menu details panel — and each
    used to re-derive this from the sidebar state, which is the same sentence
    written three times and three places for it to drift.

    An empty id while the sidebar is still loading means no draft can be read or
    written yet, no DM can be refused as a conversation with yourself, and no
    row is marked "Você" — which is the same "nothing to show" state a fresh
    login already produces.
  */
  const currentUserId = sidebar.state.status === "ready" ? sidebar.state.currentUserId : "";
  const activeUserIdRef = useRef("");
  useEffect(() => {
    if (currentUserId) activeUserIdRef.current = currentUserId;
  }, [currentUserId]);
  const drafts = useConversationDrafts(currentUserId);
  // Issue #769, "FASE 14 — LOGOUT": draft text/attachments/voice are
  // sensitive content. A logout, or a fresh login over a stale session,
  // both fire this — clearing on either direction is what keeps a second
  // user signing in on the same tab from ever seeing the first user's
  // drafts, without this component needing to know which direction fired.
  // Silent token refreshes ("refresh") keep the active session and drafts intact.
  useEffect(
    () =>
      onAuthChange((change) => {
        if (change === "refresh") return;
        drafts.clearAllDrafts();
        if (activeUserIdRef.current) {
          clearUserViewportPersistence(activeUserIdRef.current);
          activeUserIdRef.current = "";
        }
        disposeNotificationSoundPlayer();
      }),
    [drafts],
  );
  // The first click, tap or key press unlocks audio and warms every sound, so
  // a chime starts the moment its message arrives (see notificationSound).
  useEffect(() => installNotificationSoundUnlock(), []);
  const {
    state,
    retry,
    setPinned,
    markRead,
    renameChannel,
    renameGroup,
    setGroupAvatar,
    setMuted,
    leaveConversation,
    inAppAlert,
    dismissInAppAlert,
  } = sidebar;
  // Details opened from a row menu, for that row's target (issue #527). Held
  // here rather than in ChatMessageArea because the target may be a
  // conversation other than the open one, and opening it must not navigate.
  const { pathname } = useLocation();
  const navigationType = useNavigationType();
  const navigate = useNavigate();
  /*
    Owned here, but deliberately *not* given a lifetime here. The shell outlives
    every surface that can start an open-DM, so it has no lifetime to lend: the
    route looked like one and was not, because a details panel can close, or
    turn to somebody else, without the URL moving at all — and a reply for the
    person it had asked about would still have navigated. Each surface declares
    its own lifetime instead, by registering an origin (see
    `useDirectMessageOrigin`), and the coordinator cancels what nobody is
    waiting for any more.
  */
  const directMessage = useDirectMessageCoordinator({
    currentUserId,
    refreshConversations: retry,
    navigate,
  });
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false);
  const [navigateSidebarRelative, setNavigateSidebarRelative] = useState<
    (direction: -1 | 1) => void
  >(() => () => {});
  const setSidebarNavigation = useCallback((handler: (direction: -1 | 1) => void) => {
    setNavigateSidebarRelative(() => handler);
  }, []);
  // The route is part of the panel's identity, not something an effect syncs to
  // it: navigating away closes the panel because the value stored alongside it
  // stops matching, with no extra render pass. The panel is a peek at one
  // conversation, not a second persistent surface to keep in step with a route.
  const [sidebarDetails, setSidebarDetails] = useState<
    (SidebarDetailsTarget & { pathname: string }) | null
  >(null);
  const workspaceId = state.status === "ready" ? state.workspaceId : "";
  const dms = state.status === "ready" ? state.dms : EMPTY_DMS;
  const channels = state.status === "ready" ? state.channels : EMPTY_CHANNELS;
  const openDetailsTarget = liveDetailsTarget(sidebarDetails, pathname, { channels, dms });

  const detailsCanonicalName = detailsTargetName(openDetailsTarget, { channels, dms });

  // The rename the row-menu panel may offer for *its own* target (issue #893),
  // which is not necessarily the conversation that is open. Resolved from the
  // canonical sidebar list, so the capability is the server's own — and
  // undefined whenever this caller may not rename it, which is what leaves the
  // panel with no affordance at all.
  const renameDetailsTarget = useMemo(
    () =>
      conversationRenameAction({
        kind: openDetailsTarget?.kind ?? null,
        targetId: openDetailsTarget?.id ?? "",
        channels,
        renameChannel,
        renameGroup,
      }),
    [openDetailsTarget, channels, renameChannel, renameGroup],
  );

  // The navigation is a column on wide viewports and a drawer below them
  // (issue #467). Only the open/closed boolean lives here; which of the two it
  // is at a given width is decided in AppShell.css.
  // Entered straight after a sign-in (issue #1123) or by reloading the page
  // (issue #1130), it starts open so the conversation list is the first thing
  // on screen.
  const loginEntry = useLoginEntry();
  const reloadEntry = useDocumentReloadEntry();
  const {
    open: navOpen,
    modal: navModal,
    toggle: toggleNav,
    show: showNav,
    close: setNavClosed,
  } = useNavDrawer(
    pathname,
    loginEntry || reloadEntry,
    // On a phone the home *is* the list (issue #1390), unless a row's details cover it.
    phone && pathname === "/chat" && openDetailsTarget === null,
  );
  const navToggleRef = useRef<HTMLElement>(null);
  const searchButtonRef = useRef<HTMLButtonElement>(null);
  const newConversationButtonRef = useRef<HTMLButtonElement>(null);
  // The sidebar owns the dialog and when it may open; the empty home only
  // presses the same button (issue #1389).
  const conversationOpenerRef = useRef<HTMLElement>(null);
  const startConversation = useCallback((opener: HTMLElement) => {
    conversationOpenerRef.current = opener;
    newConversationButtonRef.current?.click();
  }, []);
  const mainRef = useRef<HTMLElement>(null);
  const restoreMeetingFocus = useCallback(
    (opener: HTMLElement | null) => {
      // A closing drawer remains CSS-visible during its transition. Its state
      // takes precedence so focus never lands on a control about to disappear.
      const closedDrawerOpener = !navOpen && opener?.closest(`#${chatNavigationId}`);
      const toList = listControl(navToggleRef.current);
      if (closedDrawerOpener && restoreOpenerFocus(toList, null)) return;
      if (!restoreOpenerFocus(opener, toList)) restoreOpenerFocus(searchButtonRef.current, null);
    },
    [navOpen],
  );
  // Closing always hands focus back to the control that opened the drawer: it
  // is the one element that is on screen in every drawer state, so a keyboard
  // user never lands nowhere.
  const closedByUserRef = useRef(false);
  const closeNav = useCallback(() => {
    setNavClosed();
    closedByUserRef.current = true;
    navToggleRef.current?.focus();
  }, [setNavClosed]);
  // Set when Back leaves the search, the favourites or a phone's conversation,
  // settled once the destination is on screen (the effect after useSearchOpener).
  const surfaceReturnRef = useRef(false);
  // Opened by the conversation's Back, focus moves to the drawer's own control —
  // the conversation behind it is inert now — exactly as when opened on entry.
  // On a phone the list has a route of its own, and Back goes to it.
  const openNavFromBack = useCallback(() => {
    if (phone) {
      surfaceReturnRef.current = true;
      void navigate("/chat");
      return;
    }
    showNav();
    navToggleRef.current?.focus();
  }, [phone, navigate, showNav]);
  const contextualBack = useConversationBack(
    state,
    sidebar.identityPending,
    sidebar.confirmingIdentity,
    openNavFromBack,
  );
  const goBack = useCallback(() => {
    const travelled = contextualBack();
    // Surface headers unmount on return, including a return to the empty Home.
    if (travelled && isReturnSurface(pathname)) surfaceReturnRef.current = true;
    return travelled;
  }, [contextualBack, pathname]);
  // The row control the panel was opened from, kept so closing can hand focus
  // back to it. A ref rather than state: nothing renders from it, and it must
  // survive the render that closes the panel. Captured here rather than read
  // from `document.activeElement`, which by this point is still the menu item
  // that is about to unmount — the menu restores its own trigger in an effect,
  // one commit later.
  const detailsOpenerRef = useRef<HTMLElement | null>(null);
  // Opening the alert is the one action it offers, and it is plain navigation:
  // the alert is a pointer at a conversation, not a place to read it.
  const openInAppAlert = useCallback(
    (alert: InAppAlert) => {
      dismissInAppAlert();
      navigate(`/chat/${alert.targetKind}/${encodeURIComponent(alert.targetId)}`);
    },
    [dismissInAppAlert, navigate],
  );
  const openSearch = useSearchOpener(
    { pathname, navigationType, navModal },
    navigate,
    navToggleRef,
  );
  // A surface left by Back with nothing restoring its opener — entered by the
  // browser's Forward, say — would drop focus to <body>. Only once the
  // destination is on screen, and only if nothing took focus: focusing at the
  // press, still on the surface, makes the arriving composer adopt that control
  // as its baseline and take focus from it one frame later.
  useEffect(() => {
    if (!surfaceReturnRef.current) return;
    surfaceReturnRef.current = false;
    if (document.activeElement === document.body) {
      restoreOpenerFocus(navToggleRef.current, searchButtonRef.current);
    }
  }, [pathname]);
  const commandRegistry = useMemo(
    () =>
      createCommandRegistry({
        openSearch,
        openShortcutHelp: () => setShortcutHelpOpen(true),
        previousConversation: () => navigateSidebarRelative(-1),
        nextConversation: () => navigateSidebarRelative(1),
        historyBack: () => navigate(-1),
        historyForward: () => navigate(1),
      }),
    [navigate, navigateSidebarRelative, openSearch],
  );
  useShortcutManager(commandRegistry, GLOBAL_SHORTCUT_SCOPE);
  const openSidebarDetails = useCallback(
    (kind: "channel" | "dm", targetId: string, opener: HTMLElement | null) => {
      const resolved = resolveDetailsTarget(kind, targetId, dms);
      if (!resolved) return;
      detailsOpenerRef.current = opener;
      setSidebarDetails({ ...resolved, pathname });
      // The row menu that asked for this is inside the drawer, and the panel
      // covers the same area the drawer does. Closing it is what keeps the two
      // from being stacked over each other on a phone.
      closeNav();
    },
    [dms, pathname, closeNav],
  );
  // The panel's single close path — the close button and Escape both arrive
  // here through the same `onClose` — so focus is restored once, from one place,
  // whichever gesture closed it.
  const closeSidebarDetails = useCallback(() => {
    setSidebarDetails(null);
    // On a phone the panel still covers the header's Back: it waits for the panel to leave.
    closedByUserRef.current = !restoreOpenerFocus(detailsOpenerRef.current, navToggleRef.current);
    detailsOpenerRef.current = null;
  }, []);

  // Except in a phone's conversation, where that control leaves with the list
  // and the way back to it is the conversation's own.
  useEffect(() => {
    if (navOpen || sidebarDetails || !closedByUserRef.current) return;
    closedByUserRef.current = false;
    if (document.activeElement === document.body)
      restoreOpenerFocus(listControl(navToggleRef.current), null);
  }, [navOpen, sidebarDetails]);

  function handleShellKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!navModal || event.key !== "Escape") return;
    // React bubbles a portal's events to its React parent rather than its DOM
    // one, so the Escape that dismisses a dialog opened from inside the drawer —
    // "Nova conversa", renaming, leaving — would otherwise close the drawer
    // underneath it as well. Only a keystroke that really happened inside the
    // shell closes the drawer.
    if (!event.currentTarget.contains(event.target as Node)) return;
    closeNav();
  }

  return (
    <MeetingSchedulingProvider
      userId={currentUserId}
      workspaceId={workspaceId}
      channels={channels}
      dms={dms}
      identityPending={sidebar.identityPending}
      confirmingIdentity={sidebar.confirmingIdentity}
      restoreFocus={restoreMeetingFocus}
    >
      <MeetingCallActions>
        <MeetingDetailsProvider channels={channels} dms={dms}>
          <div
            className="chat-app"
            data-testid="chat-shell"
            data-nav-open={dataFlag(navOpen)}
            data-details-open={dataFlag(openDetailsTarget !== null)}
            onKeyDown={handleShellKeyDown}
          >
            {redesign && !navModal && (
              <button
                type="button"
                className="skip-link"
                onClick={() => focusOnce(mainRef.current)}
              >
                {pathname.startsWith("/chat/") ? "Ir para a conversa" : "Ir para o conteúdo"}
              </button>
            )}
            {/* The toggle keeps focus through open and close alike, so closing from
          here needs no focus restoration of its own — unlike the backdrop, the
          Escape key and the row menu below, which all hand it back. */}
            {!phone && <ChatNavBar open={navOpen} onToggle={toggleNav} toggleRef={navToggleRef} />}
            <ChatSidebar
              state={state}
              retry={retry}
              setPinned={setPinned}
              markRead={markRead}
              renameChannel={renameChannel}
              renameGroup={renameGroup}
              setGroupAvatar={setGroupAvatar}
              setMuted={setMuted}
              leaveConversation={leaveConversation}
              onOpenDetails={openSidebarDetails}
              onOpenSearch={() => commandRegistry.execute("search.open")}
              searchButtonRef={searchButtonRef}
              newConversationButtonRef={newConversationButtonRef}
              conversationOpenerRef={conversationOpenerRef}
              onNavigateRelativeChange={setSidebarNavigation}
              onSelected={setNavClosed}
              draftSummaries={drafts.summaries}
            />
            {/* Pointer half of "the background is not interactive while the drawer is
          open"; `inert` below is the keyboard and assistive-technology half.
          A real named button rather than a decorative overlay: it sits between
          the drawer and the conversation in tab order, so tabbing past the end
          of the drawer reaches an explicit way out instead of nothing. */}
            {navModal && !phone && (
              <button
                type="button"
                className="chat-app__nav-backdrop"
                aria-label="Fechar a navegação"
                onClick={closeNav}
                data-testid="chat-nav-backdrop"
              />
            )}
            <main
              ref={mainRef}
              className="chat-app__main"
              aria-label={mainAriaLabel(pathname)}
              inert={navModal}
            >
              <Outlet context={{ ...sidebar, drafts, directMessage, goBack, startConversation }} />
            </main>
            {phone && <PhoneTabs listOpen={navOpen} listRef={navToggleRef} />}
            <SidebarDetailsPanel
              target={openDetailsTarget}
              currentUserId={currentUserId}
              workspaceId={workspaceId}
              onRename={renameDetailsTarget}
              canonicalName={detailsCanonicalName}
              // The same coordinator the conversation's own surfaces use, so a
              // recipient already being resolved there is joined rather than
              // requested again. The panel declares its own lifetime on top of it.
              coordinator={directMessage}
              onClose={closeSidebarDetails}
            />
            <DirectMessageError coordinator={directMessage} />
            <WhatsNewHost />
            {/* The in-app channel of the delivery plan (issue #744). Whether it is
          here at all was decided by chat-service for this recipient; this shell
          only renders what the decision allowed. Keyed by the message so a newer
          alert replaces the current one outright rather than inheriting its
          dismissal timer. */}
            {inAppAlert && (
              <InAppMessageAlert
                key={inAppAlert.messageId}
                alert={inAppAlert}
                workspaceId={workspaceId}
                onOpen={openInAppAlert}
                onDismiss={dismissInAppAlert}
              />
            )}
            <SoundUnlockNotice />
            {shortcutHelpOpen && (
              <KeyboardShortcutsDialog onClose={() => setShortcutHelpOpen(false)} />
            )}
          </div>
        </MeetingDetailsProvider>
      </MeetingCallActions>
    </MeetingSchedulingProvider>
  );
}
