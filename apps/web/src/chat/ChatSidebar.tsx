import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
  type RefObject,
} from "react";
import { Link, useLocation, useNavigate } from "react-router";

import { useMeetingScheduling } from "../meetings/meetingContext";

import "./ChatSidebar.css";
import "../redesign/sidebar.css";
import { useAppearance } from "../redesign/useAppearance";
import ChannelIcon from "./ChannelIcon";
import { channelAccessibleName } from "./channelIdentity";
import { useSelfProfile } from "../profile/selfProfile";
import { partitionDMs, type Channel, type ChannelCategory, type DMConversation } from "./chatTypes";
import ConversationActionsMenu from "./ConversationActionsMenu";
import {
  actionsTriggerLabel,
  conversationActions,
  conversationTargetKind,
  type ConversationActionId,
  type ConversationTarget,
} from "./conversationActions";
import GroupAvatar from "./GroupAvatar";
import GroupIdentityDialog from "./GroupIdentityDialog";
import { useGroupIdentityDialog } from "./useGroupIdentityDialog";
import LeaveConversationDialog from "./LeaveConversationDialog";
import RenameChannelDialog from "./RenameChannelDialog";
import { avatarColorFor } from "./messageDisplay";
import NewConversationDialog from "./NewConversationDialog";
import { presenceTargetKey, usePresenceDetail, type PresenceState } from "./presence";
import { describePresence } from "./presenceDescription";
import { UserAvatar } from "./UserAvatar";
import PresenceDot from "./PresenceDot";
import PresenceStatusMenu from "./PresenceStatusMenu";
import SidebarUserMenu from "./SidebarUserMenu";
import SidebarNotificationsItem from "../notifications/SidebarNotificationsItem";
import { sortByActivity } from "./sidebarOrder";
import { formatPendingCount } from "./chatViewportState";
import {
  adjacentSidebarConversation,
  type SidebarConversationTarget,
} from "./sidebarConversationNavigation";
import { useSidebarSectionPreferences } from "./sidebarSectionPreferences";
import type { SidebarState } from "./useChatSidebar";
import type { DraftSummary } from "./useConversationDrafts";

/**
 * The pinned indicator (issue #527).
 *
 * A pin is now *state* and never an action: it is drawn only on a pinned row,
 * it is filled white so it reads as "on" without depending on colour alone, and
 * it is `aria-hidden` because the row's own accessible name already says
 * "fixado". Unpinning happens in the "…" menu, like every other action.
 *
 * An unpinned row draws nothing here — no ghost pin, no reserved outline — which
 * is what makes "has a pin" mean exactly one thing on screen.
 */
function PinnedIndicator() {
  return (
    <span className="chat-sidebar__pinned" aria-hidden="true" data-testid="chat-sidebar-pinned">
      <svg viewBox="0 0 24 24" fill="currentColor" className="chat-sidebar__icon" focusable="false">
        <path d="M12 17v5M7 3h10l-2 5v4l3 3H6l3-3V8L7 3Z" />
      </svg>
    </span>
  );
}

// ── Inline SVG icons ─────────────────────────────────────────────────────────

function IconAdd() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="chat-sidebar__add-icon"
      aria-hidden="true"
    >
      <line x1="12" y1="5" x2="12" y2="19" />
      <line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  );
}

function IconStar() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="chat-sidebar__icon"
      aria-hidden="true"
    >
      <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
    </svg>
  );
}

function IconSearch() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="chat-sidebar__icon"
      aria-hidden="true"
    >
      <circle cx="11" cy="11" r="8" />
      <line x1="21" y1="21" x2="16.65" y2="16.65" />
    </svg>
  );
}

function IconChevronDown() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="chat-sidebar__chevron-icon"
      aria-hidden="true"
    >
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}

// ── Avatar helpers ────────────────────────────────────────────────────────────

interface AvatarProps {
  userId: string;
  workspaceId: string;
  displayName: string;
  avatarUrl?: string;
  color?: string;
  /**
   * Live presence (RF-58). Absent for an avatar that stands for a conversation
   * rather than a person — a group has no single state to report.
   *
   * The dot is decoration: the row that owns this avatar names the state in its
   * accessible label, so nothing here has to be reachable on its own.
   */
  status?: PresenceState;
  /** The dot's hover text, when the row has more to say than the state. */
  statusTitle?: string;
  size?: "sm" | "md";
}

function Avatar({
  userId,
  workspaceId,
  displayName,
  avatarUrl,
  color = "purple",
  status,
  statusTitle,
  size = "sm",
}: AvatarProps) {
  return (
    <span
      className={`chat-sidebar__avatar chat-sidebar__avatar--${color} chat-sidebar__avatar--${size}`}
      aria-hidden="true"
    >
      <UserAvatar
        userId={userId}
        workspaceId={workspaceId}
        displayName={displayName}
        avatarUrl={avatarUrl}
        presence={status}
        presenceTitle={statusTitle}
        size={size}
        presenceRingColor="var(--cs-sidebar-bg)"
        imageClassName="chat-sidebar__avatar-img"
      />
    </span>
  );
}

// ── Loading skeleton ──────────────────────────────────────────────────────────

function LoadingSkeleton() {
  return (
    <div className="chat-sidebar__skeleton" aria-label="Carregando sidebar" role="status">
      <div className="chat-sidebar__skeleton-label" />
      {[1, 2, 3].map((i) => (
        <div key={i} className="chat-sidebar__skeleton-item" />
      ))}
      <div className="chat-sidebar__skeleton-label chat-sidebar__skeleton-label--mt" />
      {[1, 2].map((i) => (
        <div key={i} className="chat-sidebar__skeleton-item" />
      ))}
    </div>
  );
}

// ── Error state ───────────────────────────────────────────────────────────────

interface ErrorStateProps {
  onRetry: () => void;
}

function ErrorState({ onRetry }: ErrorStateProps) {
  return (
    <div className="chat-sidebar__error" role="alert">
      <p className="chat-sidebar__error-msg">Não foi possível carregar os canais.</p>
      <button
        type="button"
        className="chat-sidebar__retry-btn"
        onClick={onRetry}
        aria-label="Tentar novamente"
      >
        Tentar novamente
      </button>
    </div>
  );
}

// ── Section shell ─────────────────────────────────────────────────────────────

/** Plural-aware Portuguese count phrase, screen-reader text for the header count (issue #779). */
function unreadConversationCountLabel(count: number): string {
  return `${count} conversa${count === 1 ? "" : "s"} não lida${count === 1 ? "" : "s"}`;
}

interface SectionProps {
  /** Stable id; the collapse button owns it and each list is labelled by it. */
  labelId: string;
  title: string;
  /** Only the first section sits flush against the CTA above it. */
  spaced?: boolean;
  /** Per-section state; a collapsed section still lists its unread conversations (issue #1005). */
  collapsed: boolean;
  onToggleCollapse: () => void;
  /** Conversations with unread in this section, never a sum of message counts. */
  badgeCount: number;
  children: React.ReactNode;
}

/**
 * One sidebar category: a real heading plus its list (issue #396), with a
 * single collapse/expand control (issue #1005). Collapsing never hides
 * activity: the caller keeps the section's unread conversations listed.
 *
 * The collapse button is the only element inside the `<h2>`, so the heading's
 * accessible name stays exactly the section title; the count sits beside it
 * and does not change that name. The count is rendered only when there is
 * something to count (issue #787) — a literal "0" beside every quiet section
 * was noise, and an absent element also stops reserving width in the header.
 *
 * The list lives inside each list component rather than here so that an empty
 * section renders its message *instead of* a list with nothing in it.
 */
function Section({
  labelId,
  title,
  spaced,
  collapsed,
  onToggleCollapse,
  badgeCount,
  children,
}: SectionProps) {
  return (
    <section className="chat-sidebar__section" aria-labelledby={labelId}>
      <div
        className={`chat-sidebar__section-label${spaced ? " chat-sidebar__section-label--mt" : ""}`}
      >
        <h2 id={labelId} className="chat-sidebar__section-heading">
          <button
            type="button"
            className="chat-sidebar__section-collapse"
            aria-expanded={!collapsed}
            onClick={onToggleCollapse}
          >
            <span
              className={`chat-sidebar__section-chevron${collapsed ? " chat-sidebar__section-chevron--collapsed" : ""}`}
            >
              <IconChevronDown />
            </span>
            {title}
          </button>
        </h2>
        {badgeCount > 0 ? (
          <span
            className="chat-sidebar__section-unread-count"
            aria-label={unreadConversationCountLabel(badgeCount)}
          >
            {badgeCount}
          </span>
        ) : null}
      </div>
      {children}
    </section>
  );
}

/**
 * The unread badge never depends on color alone to signal a mention: the
 * accessible name says so explicitly, and the visible "@" prefix carries the
 * same information for sighted users who don't rely on the badge's color.
 */
function unreadBadgeLabel(count: number, hasMentionUnread?: boolean): string {
  if (count > 99) {
    return hasMentionUnread ? "Mais de 99 não lidas, incluindo menção" : "Mais de 99 não lidas";
  }
  return hasMentionUnread ? `${count} não lidas, incluindo menção` : `${count} não lidas`;
}

type UnreadCounts = Pick<Channel, "unreadCount" | "unreadMentionCount" | "hasMentionUnread">;

/**
 * The unread badges of a row. A server that counts mentions (#1393) gets them
 * in a badge of their own, "@2", before the total; the total is left out when
 * every unread message is a mention, since it would repeat the number. One that
 * does not keeps the single badge, marked with the "@".
 */
function UnreadBadges({ row }: { row: UnreadCounts }) {
  const total = row.unreadCount ?? 0;
  if (total <= 0) return null;
  const mentions = row.unreadMentionCount;
  const marked = mentions === undefined && row.hasMentionUnread;
  return (
    <>
      {mentions !== undefined && mentions > 0 && (
        <span
          className="chat-sidebar__unread-badge chat-sidebar__unread-badge--mention"
          aria-label={mentionBadgeLabel(mentions)}
        >
          <MentionMark />
          {formatPendingCount(mentions)}
        </span>
      )}
      {total > (mentions ?? 0) && (
        <span
          className={`chat-sidebar__unread-badge${marked ? " chat-sidebar__unread-badge--mention" : ""}`}
          aria-label={unreadBadgeLabel(total, marked)}
        >
          {marked && <MentionMark />}
          {formatPendingCount(total)}
        </span>
      )}
    </>
  );
}

function mentionBadgeLabel(count: number): string {
  if (count > 99) return "Mais de 99 menções não lidas";
  return count === 1 ? "1 menção não lida" : `${count} menções não lidas`;
}

function MentionMark() {
  return (
    <span aria-hidden="true" className="chat-sidebar__unread-badge-mention-mark">
      @
    </span>
  );
}

// ── Draft indicator (issue #769) ────────────────────────────────────────────

/**
 * Context rather than a prop threaded through ChannelList/ChannelsByCategory/
 * DMList/DMRow: those already pass RowActionsProps down unchanged to every
 * row, and a keystroke-driven value has no business widening that surface.
 * Provided once at ChatSidebar's root; read only by the two row components
 * that actually draw the indicator.
 */
const DraftSummariesContext = createContext<ReadonlyMap<string, DraftSummary>>(new Map());

/**
 * The draft-key convention ChatMessageArea/ChatComposer already use —
 * "channel"/"dm" only, never "group": a group DM is still kind "dm" to the
 * route and the composer, unlike ConversationTarget's three-way kind used
 * for row actions above.
 */
function draftKeyFor(kind: "channel" | "dm", id: string): string {
  return `${kind}:${id}`;
}

/**
 * "Rascunho" (issue #769; simplified by issue #845) — never text, a file
 * count or a voice description (privacy: "PRIVACIDADE DA SIDEBAR"), and
 * never shown on the conversation that is currently open: the existence of
 * a draft and the visibility of this badge are different things (issue
 * #845, "CONVERSA ATIVA") — the composer already shows the draft there.
 */
function DraftIndicator({
  summary,
  isActive,
}: {
  summary: DraftSummary | undefined;
  isActive: boolean;
}) {
  if (!summary || isActive) return null;
  return (
    <span className="chat-sidebar__draft-badge" data-testid="chat-sidebar-draft-badge">
      Rascunho
    </span>
  );
}

// ── Row actions ───────────────────────────────────────────────────────────────

/**
 * What every row needs to draw its "…" menu, threaded through the two list
 * components unchanged.
 *
 * `openTargetKey` is the identity of the single open menu — `type:id` — held by
 * the sidebar rather than by each row, so at most one popup exists in the tree
 * at a time and a reorder or a category collapse cannot leave an orphan one
 * behind: the row that owns it simply stops matching.
 */
interface RowActionsProps {
  openTargetKey: string | null;
  onOpenChange: (key: string, open: boolean) => void;
  onAction: (
    target: ConversationTarget,
    action: ConversationActionId,
    trigger: HTMLButtonElement | null,
  ) => void;
}

function targetKey(target: ConversationTarget): string {
  return `${target.kind}:${target.id}`;
}

/**
 * One row's trailing controls: the pinned state, then the actions menu.
 *
 * Both live outside the row's link — a control inside a link is neither valid
 * nor reachable — and the container reserves its width
 * unconditionally, so a menu appearing on hover cannot shift the name, the
 * avatar or the unread badge by a pixel.
 */
function RowActions({
  target,
  openTargetKey,
  onOpenChange,
  onAction,
}: RowActionsProps & { target: ConversationTarget }) {
  const key = targetKey(target);
  return (
    <span className="chat-sidebar__trailing">
      {target.pinned && <PinnedIndicator />}
      <ConversationActionsMenu
        triggerLabel={actionsTriggerLabel(target)}
        actions={conversationActions(target)}
        open={openTargetKey === key}
        onOpenChange={(open) => onOpenChange(key, open)}
        onAction={(action, trigger) => onAction(target, action, trigger)}
      />
    </span>
  );
}

function hasUnread(count: number | undefined): boolean {
  return count != null && count > 0;
}

/**
 * The row's accessible name carries the pinned state in words.
 *
 * That is what lets the pin itself stay decorative: a screen-reader user hears
 * "Canal geral, fixado" from the one link of the row, instead of meeting a
 * second focusable control whose only job is to say so.
 */
function withPinnedSuffix(label: string, pinned: boolean): string {
  return pinned ? `${label}, fixado` : label;
}

/** What the badges of a row show, in words: the link's name replaces its content. */
function rowStateDescription(muted: boolean, row: UnreadCounts): string {
  const total = row.unreadCount ?? 0;
  const mentions = row.unreadMentionCount ?? 0;
  const marked = row.unreadMentionCount === undefined && row.hasMentionUnread;
  return [
    muted && "Silenciada",
    mentions > 0 && mentionBadgeLabel(mentions),
    total > mentions && unreadBadgeLabel(total, marked),
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * The conversation of a row, as a link in a list (issue #1413). It used to be an
 * `option` of a `listbox`, which may hold nothing but options — and every row
 * also has its actions menu.
 */
function ConversationLink({
  target,
  label,
  isActive,
  unread,
  className,
  onSelect,
  children,
}: {
  target: ConversationTarget;
  label: string;
  isActive: boolean;
  unread: UnreadCounts;
  className: "chat-sidebar__nav-item" | "chat-sidebar__dm-item";
  onSelect: (id: string) => void;
  children: React.ReactNode;
}) {
  const descriptionId = useId();
  const description = rowStateDescription(target.muted, unread);
  const kind = target.kind === "channel" ? "channel" : "dm";
  return (
    <>
      <a
        href={`/chat/${kind}/${encodeURIComponent(target.id)}`}
        draggable={false}
        aria-current={isActive}
        aria-label={withPinnedSuffix(label, target.pinned)}
        aria-describedby={description ? descriptionId : undefined}
        className={`${className}${isActive ? ` ${className}--active` : ""}${target.hasUnread ? ` ${className}--unread` : ""}`}
        onClick={(event) => {
          // With a modifier it is the browser's: another tab, another window.
          if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          onSelect(target.id);
        }}
      >
        {children}
      </a>
      {description && (
        <span id={descriptionId} hidden>
          {description}
        </span>
      )}
    </>
  );
}

// ── Channel list ──────────────────────────────────────────────────────────────

interface ChannelListProps {
  channels: Channel[];
  activeChannelId: string | undefined;
  onSelect: (id: string) => void;
  labelId: string;
  actions: RowActionsProps;
}

function ChannelList({ channels, activeChannelId, onSelect, labelId, actions }: ChannelListProps) {
  const draftSummaries = useContext(DraftSummariesContext);
  if (channels.length === 0) {
    return (
      <p className="chat-sidebar__empty" role="status">
        Nenhum canal disponível.
      </p>
    );
  }

  return (
    <ul className="chat-sidebar__section-list" aria-labelledby={labelId}>
      {channels.map((ch) => {
        const isActive = ch.id === activeChannelId;
        const isPrivate = ch.type === "private";
        const target: ConversationTarget = {
          kind: "channel",
          id: ch.id,
          name: ch.name,
          pinned: Boolean(ch.pinnedAt),
          canRename: ch.canRename,
          isGeneral: ch.isGeneral,
          muted: Boolean(ch.muted),
          hasUnread: hasUnread(ch.unreadCount),
        };
        return (
          <li key={ch.id} className="chat-sidebar__item-row">
            <ConversationLink
              target={target}
              label={channelAccessibleName(ch.name, isPrivate)}
              isActive={isActive}
              unread={ch}
              className="chat-sidebar__nav-item"
              onSelect={onSelect}
            >
              <ChannelIcon isPrivate={isPrivate} className="chat-sidebar__icon" />
              <span className="chat-sidebar__row-lines">
                <span className="chat-sidebar__row-line">
                  <span className="chat-sidebar__nav-item-name">{ch.name}</span>
                  <UnreadBadges row={ch} />
                </span>
                <DraftIndicator
                  summary={draftSummaries.get(draftKeyFor("channel", ch.id))}
                  isActive={isActive}
                />
              </span>
            </ConversationLink>
            <RowActions target={target} {...actions} />
          </li>
        );
      })}
    </ul>
  );
}

// ── DM / group list ───────────────────────────────────────────────────────────

interface DMListProps {
  /** Already narrowed to a single canonical category by partitionDMs. */
  dms: DMConversation[];
  activeDMId: string | undefined;
  onSelect: (id: string) => void;
  labelId: string;
  emptyMessage: string;
  actions: RowActionsProps;
  workspaceId: string;
}

/**
 * One conversation row.
 *
 * Its own component because presence is a subscription, and a subscription
 * needs a hook: keeping it here means the row of the person who just went away
 * re-renders and the other forty do not. The group branch calls the same hook
 * with no id — a group has no single presence — so the rule of hooks holds
 * without a second component.
 */
function DMRow({
  dm,
  isActive,
  onSelect,
  actions,
  workspaceId,
}: {
  dm: DMConversation;
  isActive: boolean;
  onSelect: (id: string) => void;
  actions: RowActionsProps;
  workspaceId: string;
}) {
  const isGroup = dm.type === "group";
  const draftSummaries = useContext(DraftSummariesContext);
  const counterpart = dm.counterpart;
  // Scoped to this conversation: the counterpart is one of its two participants,
  // so the server's roster for it is exactly the list that would have named them.
  const presenceDetail = usePresenceDetail(
    isGroup ? undefined : counterpart?.userId,
    presenceTargetKey("dm", dm.id),
  );
  const presence = presenceDetail.state;
  const baseLabel = isGroup ? `Grupo ${dm.name}` : `Mensagem direta com ${dm.name}`;
  // Presence in words, in the row's accessible name. The dot is what a sighted
  // user sees and this is what a screen reader hears, from the same value —
  // and it is why the avatar does not need to become a focusable control to
  // make the state reachable by keyboard. No clock: a list row says what the
  // state is and why ("Ocupado · Em chamada"), never a permanent last seen.
  const presenceText = describePresence(presenceDetail);
  const label = presence === "unknown" ? baseLabel : `${baseLabel}, ${presenceText}`;
  // A group is a group and a 1:1 is a 1:1, from the server's own discriminator —
  // the same value partitionDMs filed this row under. It is what keeps "Sair"
  // out of a direct conversation structurally rather than by a check at the end.
  const target: ConversationTarget = {
    kind: isGroup ? "group" : "dm",
    id: dm.id,
    name: dm.name,
    pinned: Boolean(dm.pinnedAt),
    muted: Boolean(dm.muted),
    hasUnread: hasUnread(dm.unreadCount),
  };

  return (
    <li className="chat-sidebar__item-row">
      <ConversationLink
        target={target}
        label={label}
        isActive={isActive}
        unread={dm}
        className="chat-sidebar__dm-item"
        onSelect={onSelect}
      >
        {/* The 1:1 avatar always renders — with a picture when there is
          one, with initials otherwise — so the row height never shifts
          depending on whether a counterpart has an avatar. */}
        {isGroup ? (
          <GroupAvatar name={dm.name} emoji={dm.avatarEmoji} />
        ) : (
          <Avatar
            userId={counterpart?.userId ?? ""}
            workspaceId={workspaceId}
            displayName={counterpart?.displayName ?? dm.name}
            avatarUrl={counterpart?.avatarUrl}
            color={avatarColorFor(counterpart?.userId ?? dm.id)}
            status={presence}
            statusTitle={presenceText}
            size="sm"
          />
        )}
        <span className="chat-sidebar__row-lines">
          <span className="chat-sidebar__row-line">
            <span className="chat-sidebar__dm-name">{dm.name}</span>
            {isGroup && (
              <span className="chat-sidebar__badge chat-sidebar__badge--group sr-only">grupo</span>
            )}
            <UnreadBadges row={dm} />
          </span>
          <DraftIndicator
            summary={draftSummaries.get(draftKeyFor("dm", dm.id))}
            isActive={isActive}
          />
        </span>
      </ConversationLink>
      <RowActions target={target} {...actions} />
    </li>
  );
}

function DMList({
  dms,
  activeDMId,
  onSelect,
  labelId,
  emptyMessage,
  actions,
  workspaceId,
}: DMListProps) {
  if (dms.length === 0) {
    return (
      <p className="chat-sidebar__empty" role="status">
        {emptyMessage}
      </p>
    );
  }

  return (
    <ul className="chat-sidebar__section-list" aria-labelledby={labelId}>
      {dms.map((dm) => (
        <DMRow
          key={dm.id}
          dm={dm}
          isActive={dm.id === activeDMId}
          onSelect={onSelect}
          actions={actions}
          workspaceId={workspaceId}
        />
      ))}
    </ul>
  );
}

// ── Rename dialog host ────────────────────────────────────────────────────────

/**
 * Resolves the channel a rename dialog is open for, and renders nothing when
 * there is none (issue #527).
 *
 * The name is read from the canonical list rather than captured when the menu
 * item was chosen, so the field is seeded from the same value the row shows —
 * and a channel the refetch removed (access revoked, archived) closes its dialog
 * instead of leaving a stale one open over a conversation that no longer exists.
 *
 * Its own component so ChatSidebar keeps one element here instead of a
 * three-way conditional, which is the shape that turns a container into a God
 * component one action at a time.
 */
/**
 * Resolves the conversation a rename dialog is open for, and renders nothing
 * when there is none (issue #527).
 *
 * One host for both kinds. A channel and a group are renamed through different
 * endpoints, but the dialog is the same — a name, a field and a Save — so the
 * only thing that varies is which persist function it is handed, chosen here
 * from the canonical lists rather than by the dialog.
 *
 * The name is read from those lists rather than captured when the menu item was
 * chosen, so the field is seeded from the same value the row shows, and a
 * conversation the refetch removed closes its dialog instead of leaving a stale
 * one open.
 */
function SidebarRenameDialog({
  channels,
  dms,
  targetId,
  onClose,
  onRenameChannel,
  onRenameGroup,
}: {
  channels: Channel[] | undefined;
  dms: DMConversation[] | undefined;
  targetId: string | null;
  onClose: () => void;
  onRenameChannel?: (channelId: string, displayName: string) => Promise<void>;
  onRenameGroup?: (conversationId: string, title: string) => Promise<void>;
}) {
  const channel = channels?.find((candidate) => candidate.id === targetId);
  // Groups only: a 1:1 has no title of its own, so it is never a rename target.
  const group = dms?.find((candidate) => candidate.id === targetId && candidate.type === "group");
  const rename = channel ? onRenameChannel : onRenameGroup;
  const conversation = channel ?? group;
  if (!conversation || !rename) return null;
  return (
    <RenameChannelDialog
      // Keyed by conversation so switching targets remounts with the right name
      // rather than keeping the previous edit in the field.
      key={conversation.id}
      kind={channel ? "channel" : "group"}
      channelId={conversation.id}
      currentName={conversation.name}
      onClose={onClose}
      onRename={rename}
    />
  );
}

/**
 * Resolves the group an identity dialog is open for (issue #1026). Same shape
 * as the rename host: the current identity is read from the canonical list, and
 * a group the refetch removed closes its dialog.
 */
function SidebarIdentityDialog({
  dms,
  targetId,
  currentUserId,
  onClose,
  onSave,
}: {
  dms: DMConversation[] | undefined;
  targetId: string | null;
  /** Absent until the sidebar is ready; the dialog needs the reader's history. */
  currentUserId: string | undefined;
  onClose: () => void;
  onSave?: (conversationId: string, emoji: string | undefined) => Promise<void>;
}) {
  const group = dms?.find((candidate) => candidate.id === targetId && candidate.type === "group");
  if (!group || !onSave || !currentUserId) return null;
  return (
    <GroupIdentityDialog
      key={group.id}
      groupId={group.id}
      name={group.name}
      avatarEmoji={group.avatarEmoji}
      currentUserId={currentUserId}
      onClose={onClose}
      onSave={onSave}
    />
  );
}

/**
 * Resolves the conversation a leave confirmation is open for.
 *
 * Same shape and same reasoning as the rename host above, plus one fact the
 * dialog needs and cannot derive: whether a channel is private, which decides
 * what the person is told they will lose.
 *
 * A 1:1 conversation can never appear here — it is not in either lookup — which
 * is the structural half of "a DM has no Sair".
 */
function SidebarLeaveDialog({
  channels,
  dms,
  targetId,
  onClose,
  onLeave,
}: {
  channels: Channel[] | undefined;
  dms: DMConversation[] | undefined;
  targetId: string | null;
  onClose: () => void;
  onLeave?: (target: { kind: "channel" | "dm"; targetId: string }) => Promise<void>;
}) {
  const channel = channels?.find((candidate) => candidate.id === targetId);
  const group = dms?.find((candidate) => candidate.id === targetId && candidate.type === "group");
  const conversation = channel ?? group;
  if (!conversation || !onLeave) return null;
  return (
    <LeaveConversationDialog
      key={conversation.id}
      kind={channel ? "channel" : "group"}
      name={conversation.name}
      isPrivate={channel?.type === "private"}
      onClose={onClose}
      onConfirm={() => onLeave({ kind: channel ? "channel" : "dm", targetId: conversation.id })}
    />
  );
}

// ── Safe URL decode ───────────────────────────────────────────────────────────

function safeDecodeURIComponent(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    // Malformed percent-encoding (e.g. a bare `%` or `%ZZ`) — return raw segment.
    return segment;
  }
}

/**
 * The conversation the route names, split into the two ids the lists compare
 * against. `/chat/channel/:id` and `/chat/dm/:id` are the only two shapes; a
 * malformed or unrelated path selects nothing rather than guessing.
 */
function selectionFromPath(pathname: string): {
  activeChannelId: string | undefined;
  activeDMId: string | undefined;
} {
  // pathParts: ["chat", "channel"|"dm", encodedId]. The id is decoded because
  // navigate() encodes it.
  const pathParts = pathname.split("/").filter(Boolean);
  const activeType = pathParts[1];
  const activeId = pathParts[2] ? safeDecodeURIComponent(pathParts[2]) : undefined;
  return {
    activeChannelId: activeType === "channel" ? activeId : undefined,
    activeDMId: activeType === "dm" ? activeId : undefined,
  };
}

/**
 * The canonical lists, or nothing at all while loading or on error.
 *
 * Undefined rather than empty on purpose: an empty list is a real answer ("you
 * are in no channels") and the sections render it as such, so a state that has
 * no answer yet must be distinguishable from one that does.
 */
function sidebarLists(state: SidebarState): {
  channels: Channel[] | undefined;
  dms: DMConversation[] | undefined;
  categories: ChannelCategory[] | undefined;
} {
  if (state.status !== "ready")
    return { channels: undefined, dms: undefined, categories: undefined };
  return { channels: state.channels, dms: state.dms, categories: state.categories };
}

interface ChannelsByCategoryProps {
  grouped: { category: ChannelCategory; channels: Channel[] }[];
  activeChannelId: string | undefined;
  onSelect: (id: string) => void;
  actions: RowActionsProps;
  collapsed: Record<string, boolean>;
  onToggleCategory: (key: string) => void;
  /**
   * The collapsed-section unread filter (issue #1005) already dropped every read
   * channel from `grouped`; a category that lost every channel that way is
   * skipped instead of rendering a header over an empty, misleading list —
   * distinct from a category that is genuinely empty, which keeps its usual
   * "Nenhum canal disponível" message. The channel category collapse state
   * itself (RF-17 / issue #688) is untouched either way.
   */
  hideEmptyGroups?: boolean;
}

/**
 * The channels section, with or without category headers.
 *
 * A workspace that has never created a category has exactly one implicit group,
 * and drawing a "Geral" header above the only list would be a heading that
 * distinguishes nothing — so that case renders the plain list. Everything else
 * gets one collapsible group per category, each list labelled by its own header
 * so the listbox is never anonymous.
 */
function ChannelsByCategory({
  grouped,
  activeChannelId,
  onSelect,
  actions,
  collapsed,
  onToggleCategory,
  hideEmptyGroups,
}: ChannelsByCategoryProps) {
  if (grouped.length <= 1 && grouped[0]?.category.kind === "uncategorized") {
    const channels = grouped[0]?.channels ?? [];
    if (hideEmptyGroups && channels.length === 0) return null;
    return (
      <ChannelList
        channels={channels}
        activeChannelId={activeChannelId}
        onSelect={onSelect}
        labelId={CHANNELS_LABEL_ID}
        actions={actions}
      />
    );
  }
  const visibleGroups = hideEmptyGroups
    ? grouped.filter(({ channels: categoryChannels }) => categoryChannels.length > 0)
    : grouped;
  return (
    <div className="chat-sidebar__categories-list">
      {visibleGroups.map(({ category, channels: categoryChannels }) => {
        const categoryKey = category.id ?? "uncategorized";
        const headerId = `chat-sidebar-category-${categoryKey}`;
        const isCollapsed = Boolean(collapsed[categoryKey]);
        return (
          <div key={categoryKey} className="chat-sidebar__category-group">
            <button
              type="button"
              id={headerId}
              className="chat-sidebar__category-header"
              aria-expanded={!isCollapsed}
              onClick={() => onToggleCategory(categoryKey)}
            >
              <span
                className={`chat-sidebar__category-chevron${isCollapsed ? " chat-sidebar__category-chevron--collapsed" : ""}`}
              >
                <IconChevronDown />
              </span>
              <span className="chat-sidebar__category-title">{category.name}</span>
            </button>
            {!isCollapsed && (
              <div className="chat-sidebar__category-channels">
                <ChannelList
                  channels={categoryChannels}
                  activeChannelId={activeChannelId}
                  onSelect={onSelect}
                  labelId={headerId}
                  actions={actions}
                />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ── Footer ───────────────────────────────────────────────────────────────────

function FavoritesLink({ current }: { current: boolean }) {
  const { redesign } = useAppearance();
  const active = redesign && current ? " chat-sidebar__footer-item--active" : "";
  return (
    <Link
      to="/chat/favorites"
      className={`chat-sidebar__footer-item${active}`}
      aria-label="Meus favoritos"
      aria-current={current ? "page" : undefined}
    >
      <IconStar />
      <span>Favoritos</span>
    </Link>
  );
}

// ── Footer user block ─────────────────────────────────────────────────────────

/**
 * The authenticated user's own row: picture, name and state as the one status
 * control, and Settings beside it.
 *
 * Identity comes from GET /api/auth/me through the shared self-profile cache —
 * never from a client-chosen id, never from a fixture. Until that answer exists
 * the row is identity-neutral: a placeholder of the same size, so nothing shifts
 * and no invented name ("Usuário") or invented initial ("?") is ever on screen,
 * not even for a frame. A load failure is its own state for the same reason: it
 * is not a user without an avatar.
 *
 * The status control and Settings are siblings, not nested: one interactive
 * element may not contain another.
 */
function SidebarUser({ workspaceId }: { workspaceId: string }) {
  const self = useSelfProfile();
  // "" covers absent / null / whitespace-only — normalised once, in profileApi.
  const displayName = self.status === "ready" ? self.profile.displayName : "";

  return (
    <div className="chat-sidebar__user-row">
      {self.status === "ready" ? (
        // The whole identity — avatar, name and state — is the one control
        // that sets the viewer's status (issue #798). The profile is in the
        // account menu beside it. The state comes back from the server like
        // everyone else's: nothing here decides locally that "I" am online.
        <PresenceStatusMenu selfId={self.profile.id} displayName={displayName}>
          {(trigger, summary) => (
            <button {...trigger} className="chat-sidebar__user">
              <Avatar
                // No usable name means no initials to derive: an empty swatch,
                // never "?". Its colour is still the user's own, so the row
                // does not change identity when a name arrives. No dot: the
                // state is written right below the name, once.
                userId={self.profile.id}
                workspaceId={workspaceId}
                displayName={displayName}
                avatarUrl={self.profile.avatarUrl}
                color={avatarColorFor(self.profile.id)}
                size="md"
              />
              <span className="chat-sidebar__user-identity" aria-hidden="true">
                <span className="chat-sidebar__user-name">{displayName || "Meu perfil"}</span>
                <span className="chat-sidebar__user-presence">
                  <PresenceDot state={summary.dot} inline />
                  <span className="chat-sidebar__user-presence-label">{summary.label}</span>
                </span>
              </span>
            </button>
          )}
        </PresenceStatusMenu>
      ) : (
        // Same box as the real control, so the footer does not jump when the
        // profile arrives — and nothing to press until it has.
        <div className="chat-sidebar__user">
          <span
            className="chat-sidebar__user-placeholder"
            data-state={self.status}
            data-testid="chat-sidebar-user-placeholder"
            aria-hidden="true"
          >
            <span className="chat-sidebar__avatar chat-sidebar__avatar--md chat-sidebar__user-avatar-skeleton" />
            <span className="chat-sidebar__user-name-skeleton" />
          </span>
        </div>
      )}
      <SidebarUserMenu />
    </div>
  );
}

const searchShortcut = /Mac|iPhone|iPad/.test(navigator.userAgent) ? "⌘ K" : "Ctrl K";

interface SidebarTopProps {
  searchButtonRef?: Ref<HTMLButtonElement>;
  onOpenSearch?: () => void;
  newConversationButtonRef: Ref<HTMLButtonElement>;
  newConversationDisabled: boolean;
  onNewConversation: () => void;
}

/**
 * The global actions at the top: the brand, the search and "Nova conversa".
 *
 * The search button is the brand's sibling, never nested inside its link, and
 * runs the shell's single "search.open" command — the same one Ctrl/Cmd+K runs
 * (issue #550).
 *
 * "Nova conversa" is the sidebar's single creation entry point: the dialog
 * behind it is where Pessoa/Grupo/Canal is chosen. Unavailable until the
 * sidebar is ready because the dialog needs the current user id to exclude the
 * actor from the search — never because of a role, which the server alone
 * evaluates and which channel creation does not consider at all.
 *
 * The redesign (issue #1384) changes the order of the two and which of them is
 * spelled out, so it is a different markup rather than a restyle: reordering
 * with CSS would leave the tab order behind.
 */
function SidebarTop({
  searchButtonRef,
  onOpenSearch,
  newConversationButtonRef,
  newConversationDisabled,
  onNewConversation,
}: SidebarTopProps) {
  const { redesign } = useAppearance();
  const search = (
    <button
      type="button"
      className="chat-sidebar__search"
      aria-label="Buscar no NChat"
      ref={searchButtonRef}
      title="Buscar"
      onClick={onOpenSearch}
    >
      <IconSearch />
      {redesign && (
        <>
          <span className="chat-sidebar__search-label">Buscar</span>
          <kbd className="chat-sidebar__search-keys">{searchShortcut}</kbd>
        </>
      )}
    </button>
  );
  const newConversation = (
    <button
      ref={newConversationButtonRef}
      type="button"
      className="chat-sidebar__cta"
      aria-haspopup="dialog"
      aria-label={redesign ? "Nova conversa" : undefined}
      title={redesign ? "Nova conversa" : undefined}
      disabled={newConversationDisabled}
      onClick={onNewConversation}
    >
      <IconAdd />
      {!redesign && "Nova conversa"}
    </button>
  );
  return (
    <>
      <div className="chat-sidebar__top">
        <Link
          to="/chat"
          className="chat-sidebar__brand"
          aria-label={redesign ? "Nchat" : "Nchat — Workspace Nic-Labs"}
        >
          <img
            src="/assets/icononly_transparent.png"
            alt=""
            width={30}
            height={34}
            className="chat-sidebar__brand-img"
          />
          <div className="chat-sidebar__brand-copy">
            <p className="chat-sidebar__brand-title">Nchat</p>
            {!redesign && <p className="chat-sidebar__brand-sub">Workspace Nic-Labs</p>}
          </div>
        </Link>
        {redesign ? newConversation : search}
      </div>
      {redesign ? search : newConversation}
    </>
  );
}

// ── Main sidebar ──────────────────────────────────────────────────────────────

interface ChatSidebarProps {
  state: SidebarState;
  retry: () => void;
  setPinned?: (
    target: { kind: "channel" | "dm"; targetId: string },
    pinned: boolean,
  ) => Promise<void>;
  /** Clears a conversation's unread badge without opening it (issue #527). */
  markRead?: (target: { kind: "channel" | "dm"; targetId: string }) => void;
  /** Persists a channel's new name; rejects with the API error (issue #527). */
  renameChannel?: (channelId: string, displayName: string) => Promise<void>;
  /** Persists a group's new title; rejects with the API error (issue #527). */
  renameGroup?: (conversationId: string, title: string) => Promise<void>;
  /** Sets a group's emoji, or with none returns it to Automático (#1026). */
  setGroupAvatar?: (conversationId: string, emoji: string | undefined) => Promise<void>;
  /** Silences or restores one conversation for this viewer (issue #527). */
  setMuted?: (
    target: { kind: "channel" | "dm"; targetId: string },
    muted: boolean,
  ) => Promise<void>;
  /** Removes this viewer from a channel or group (issue #527). */
  leaveConversation?: (target: { kind: "channel" | "dm"; targetId: string }) => Promise<void>;
  /**
   * Opens the details panel for the conversation whose menu was used —
   * deliberately the menu's target and never the selected one (issue #527).
   * Absent when the shell has no panel to open, which simply omits the action's
   * effect rather than the item.
   */
  onOpenDetails?: (
    kind: "channel" | "dm",
    targetId: string,
    trigger: HTMLButtonElement | null,
  ) => void;
  /** The shell-owned search action, shared by the sidebar button and shortcut command. */
  onOpenSearch?: () => void;
  searchButtonRef?: RefObject<HTMLButtonElement | null>;
  /** The shell's hold on "Nova conversa", for the empty home (issue #1389). */
  newConversationButtonRef?: RefObject<HTMLButtonElement | null>;
  /** Who asked for it from outside the sidebar: the focus goes back there. */
  conversationOpenerRef?: RefObject<HTMLElement | null>;
  /** Publishes this sidebar's visual-row selection flow to the command layer. */
  onNavigateRelativeChange?: (navigate: (direction: -1 | 1) => void) => void;
  /** A conversation was picked, the one already open included: no route change tells of that one. */
  onSelected?: () => void;
  /**
   * Which conversations have a draft, and a coarse summary of what kind
   * (issue #769) — keyed the same way as everywhere else in the chat
   * shell: "channel:<id>" / "dm:<id>". Deliberately its own coarse piece of
   * state (see useConversationDrafts' module doc): it changes on an
   * empty<->non-empty or attachment-count/kind boundary, never on a single
   * keystroke, which is what keeps typing in the composer from
   * re-rendering this whole sidebar.
   */
  draftSummaries?: ReadonlyMap<string, DraftSummary>;
  /** Compact rail mode (issue #796): keeps icon + badge without widening rail. */
  compact?: boolean;
}

/**
 * The navigation landmark's id (issue #467).
 *
 * Exported because the shell's drawer toggle has to point `aria-controls` at
 * the very element it shows and hides, and a generated id would leave the two
 * unable to agree on what that element is.
 */
export const chatNavigationId = "chat-navigation";

// Static because the sidebar is mounted once per app; each heading owns the id
// its section's listbox is labelled by.
const CHANNELS_LABEL_ID = "chat-sidebar-section-channels";
const DIRECTS_LABEL_ID = "chat-sidebar-section-directs";
const GROUPS_LABEL_ID = "chat-sidebar-section-groups";
const EMPTY_DRAFT_SUMMARIES: ReadonlyMap<string, DraftSummary> = new Map();

export default function ChatSidebar({
  state,
  retry,
  setPinned,
  markRead,
  renameChannel,
  renameGroup,
  setGroupAvatar,
  setMuted,
  leaveConversation,
  onOpenDetails,
  onOpenSearch,
  searchButtonRef,
  newConversationButtonRef: sharedNewConversationButtonRef,
  conversationOpenerRef,
  onNavigateRelativeChange,
  onSelected,
  draftSummaries = EMPTY_DRAFT_SUMMARIES,
  compact = false,
}: ChatSidebarProps) {
  const navigate = useNavigate();
  const location = useLocation();
  // One dialog, one trigger, one piece of open state: two of them could be open
  // at once, and there is nothing left for a second one to do (BUG #393).
  const [newConversationOpen, setNewConversationOpen] = useState(false);
  const [collapsedCategories, setCollapsedCategories] = useState<Record<string, boolean>>({});

  const toggleCategory = (key: string) => {
    setCollapsedCategories((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
  };

  // Collapse state for the three sections (issue #1005), scoped to
  // (user, workspace) — presentation only, so it lives here
  // rather than in useChatSidebar or a shared context. See
  // useSidebarSectionPreferences for how it stays correct on the first ready
  // render and drops any stale value when the user or workspace changes,
  // without ever calling setState during this render.
  const readyUserId = state.status === "ready" ? state.currentUserId : undefined;
  const { prefs: sectionPrefs, toggleCollapsed: toggleSectionCollapsed } =
    useSidebarSectionPreferences(
      readyUserId,
      state.status === "ready" ? state.workspaceId : undefined,
    );

  const ownNewConversationButtonRef = useRef<HTMLButtonElement>(null);
  const newConversationButtonRef = sharedNewConversationButtonRef ?? ownNewConversationButtonRef;
  const restoreFocusRef = useRef(false);
  // One line for every row action that can fail without a dialog of its own:
  // pinning and muting. Two separate states would let a stale pin error sit
  // under a fresh mute failure, and the row only ever has one thing to say.
  const [actionError, setActionError] = useState("");
  // One open menu for the whole sidebar, identified by `type:id` (issue #527).
  // Holding it here rather than per row is what keeps forty rows from mounting
  // forty popovers and forty document listeners, and it makes "the anchor stopped
  // existing" — a reorder, a collapsed category, a conversation the refetch
  // dropped — resolve itself: no row matches the key any more, so nothing renders.
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);
  // The channel a rename dialog is open for, by id. The name is read from the
  // canonical list at render time rather than captured here, so the field is
  // seeded from the same value the row shows.
  const [renamingId, setRenamingId] = useState<string | null>(null);
  // The conversation a leave confirmation is open for. Like the rename dialog,
  // it holds only an id: the name and the kind are read from the canonical list
  // at render time, so a refetch that removed the conversation closes the
  // dialog instead of leaving one open over nothing.
  const [leavingId, setLeavingId] = useState<string | null>(null);
  const identityDialog = useGroupIdentityDialog();

  useEffect(() => {
    if (!newConversationOpen && state.status === "ready" && restoreFocusRef.current) {
      const opener = conversationOpenerRef?.current;
      (opener?.isConnected ? opener : newConversationButtonRef.current)?.focus();
      if (conversationOpenerRef) conversationOpenerRef.current = null;
      restoreFocusRef.current = false;
    }
  }, [newConversationOpen, newConversationButtonRef, conversationOpenerRef, state.status]);

  const { activeChannelId, activeDMId } = selectionFromPath(location.pathname);

  // Derived on every render from the canonical list, so a refetch that reorders
  // or replaces items cannot leave a stale copy behind in either section, and
  // each section is then ordered by its own activity and by nothing else's
  // (issue #414). Three independent sorts over three disjoint lists: a busy
  // channel cannot move a group, and a busy group cannot move a DM. Ordering
  // here, on the rendered value rather than where the data arrives, means every
  // source of change — first load, refetch, realtime activity — lands in the
  // same order without each having to remember to re-apply it.
  //
  // `sortByActivity` copies before sorting, so neither the props nor the
  // reducer's state array is ever reordered in place. Rows are keyed by
  // conversation id (never by index), so React moves the existing DOM nodes
  // instead of rewriting them: the selected row stays selected, focus stays on
  // the element that had it, and the scroll position survives a reorder.
  const { channels, dms, categories } = sidebarLists(state);

  const effectiveCategories = useMemo(
    () =>
      categories && categories.length > 0
        ? categories
        : [{ id: undefined, name: "Geral", kind: "uncategorized" as const }],
    [categories],
  );

  const groupedChannelsByCategory = useMemo(() => {
    if (!channels) return [];

    const channelsByCat = new Map<string | undefined, Channel[]>();
    for (const ch of channels) {
      const key = ch.categoryId || undefined;
      const list = channelsByCat.get(key) ?? [];
      list.push(ch);
      channelsByCat.set(key, list);
    }
    return effectiveCategories.map((cat) => {
      const key = cat.id || undefined;
      const catChannels = channelsByCat.get(key) ?? [];
      const ordered = sortByActivity(catChannels);
      return {
        category: cat,
        channels: ordered,
      };
    });
  }, [channels, effectiveCategories]);

  const { orderedDirects, orderedGroups } = useMemo(() => {
    const { directs, groups } = partitionDMs(dms ?? []);
    return { orderedDirects: sortByActivity(directs), orderedGroups: sortByActivity(groups) };
  }, [dms]);

  // A collapsed section's view (issue #1005): the already-sorted list,
  // filtered to conversations with unread. Filtering after sorting rather than
  // introducing a second order, and derived from the same canonical arrays as
  // the header count and the badges, so there is never a second source of
  // truth for what counts as unread.
  //
  // Memoized, not recomputed per render: these arrays feed
  // `visualConversationOrder`, whose layout effect publishes into AppShell's
  // state. A fresh array every render republished every render — the
  // "Maximum update depth exceeded" white screen of issue #1005.
  const groupedChannelsByCategoryUnreadOnly = useMemo(
    () =>
      groupedChannelsByCategory.map(({ category, channels: categoryChannels }) => ({
        category,
        channels: categoryChannels.filter((ch) => hasUnread(ch.unreadCount)),
      })),
    [groupedChannelsByCategory],
  );
  const unreadChannelsCount = (channels ?? []).filter((ch) => hasUnread(ch.unreadCount)).length;
  const unreadDirects = useMemo(
    () => orderedDirects.filter((dm) => hasUnread(dm.unreadCount)),
    [orderedDirects],
  );
  const unreadGroups = useMemo(
    () => orderedGroups.filter((dm) => hasUnread(dm.unreadCount)),
    [orderedGroups],
  );

  // Each section's visual state. Expanded shows the whole list; collapsed
  // shows only its unread conversations, and renders no list at all when
  // there are none — so a quiet collapsed section is just its header, never
  // an incorrect "Nenhum…" empty state.
  const channelsCollapsed = sectionPrefs.channels.collapsed;
  const channelsSectionVisible = !channelsCollapsed || unreadChannelsCount > 0;
  const visibleChannelGroups = channelsCollapsed
    ? groupedChannelsByCategoryUnreadOnly
    : groupedChannelsByCategory;

  const directsSectionVisible = !sectionPrefs.directs.collapsed || unreadDirects.length > 0;
  const visibleDirects = sectionPrefs.directs.collapsed ? unreadDirects : orderedDirects;

  const groupsSectionVisible = !sectionPrefs.groups.collapsed || unreadGroups.length > 0;
  const visibleGroups = sectionPrefs.groups.collapsed ? unreadGroups : orderedGroups;

  const visualConversationOrder = useMemo<SidebarConversationTarget[]>(
    () => [
      ...(channelsSectionVisible
        ? visibleChannelGroups.flatMap(({ category, channels: categoryChannels }) =>
            collapsedCategories[category.id ?? "uncategorized"]
              ? []
              : categoryChannels.map(({ id }) => ({ kind: "channel" as const, id })),
          )
        : []),
      ...(directsSectionVisible
        ? visibleDirects.map(({ id }) => ({ kind: "dm" as const, id }))
        : []),
      ...(groupsSectionVisible ? visibleGroups.map(({ id }) => ({ kind: "dm" as const, id })) : []),
    ],
    [
      channelsSectionVisible,
      collapsedCategories,
      directsSectionVisible,
      groupsSectionVisible,
      visibleChannelGroups,
      visibleDirects,
      visibleGroups,
    ],
  );

  const selectConversation = useCallback(
    (target: SidebarConversationTarget) => {
      navigate(`/chat/${target.kind}/${encodeURIComponent(target.id)}`);
      onSelected?.();
    },
    [navigate, onSelected],
  );

  function handleChannelSelect(id: string) {
    selectConversation({ kind: "channel", id });
  }

  function handleDMSelect(id: string) {
    selectConversation({ kind: "dm", id });
  }

  useLayoutEffect(() => {
    if (!onNavigateRelativeChange) return;
    onNavigateRelativeChange((direction) => {
      const current = activeChannelId
        ? { kind: "channel" as const, id: activeChannelId }
        : activeDMId
          ? { kind: "dm" as const, id: activeDMId }
          : null;
      if (!current) return;
      const target = adjacentSidebarConversation(visualConversationOrder, current, direction);
      if (target) selectConversation(target);
    });
    return () => {
      onNavigateRelativeChange(() => {});
    };
  }, [
    activeChannelId,
    activeDMId,
    onNavigateRelativeChange,
    selectConversation,
    visualConversationOrder,
  ]);

  function handlePin(kind: "channel" | "dm", id: string, pinned: boolean) {
    if (!setPinned) return;
    setActionError("");
    void setPinned({ kind, targetId: id }, !pinned).catch(() =>
      setActionError("Não foi possível atualizar a fixação."),
    );
  }

  function handleMenuOpenChange(key: string, open: boolean) {
    // A single slot, so opening one row's menu closes any other by construction.
    setOpenMenuKey(open ? key : (current) => (current === key ? null : current));
  }

  function handleMute(target: ConversationTarget, muted: boolean) {
    if (!setMuted) return;
    setActionError("");
    void setMuted({ kind: conversationTargetKind(target.kind), targetId: target.id }, muted).catch(
      () => setActionError("Não foi possível atualizar as notificações."),
    );
  }

  /**
   * Runs one menu action against one target.
   *
   * A table rather than a cascade of ifs, and deliberately the only place that
   * maps an action id to an effect.
   *
   * Every one of these acts on `target` — the conversation whose menu was
   * opened — and never on whatever happens to be selected. That distinction is
   * the whole point of threading the target through: muting a channel from the
   * sidebar while reading a different one must silence the one that was clicked.
   *
   * None of them navigates, changes the selection or touches the composer.
   * Pinning is the #474 hook's optimistic write and rollback, marking read is
   * the same pair the navigation effect performs, muting is the equivalent for
   * notifications, and rename, details and leave only open something.
   */
  const openScheduling = useMeetingScheduling();

  function handleAction(
    target: ConversationTarget,
    action: ConversationActionId,
    trigger: HTMLButtonElement | null,
  ) {
    const apiTarget = { kind: conversationTargetKind(target.kind), targetId: target.id };
    const effects: Record<ConversationActionId, () => void> = {
      "schedule-meeting": () => openScheduling?.(apiTarget.kind, target.id, trigger),
      pin: () => handlePin(apiTarget.kind, target.id, false),
      unpin: () => handlePin(apiTarget.kind, target.id, true),
      "mark-read": () => markRead?.(apiTarget),
      mute: () => handleMute(target, true),
      unmute: () => handleMute(target, false),
      rename: () => setRenamingId(target.id),
      identity: () => identityDialog.open(target.id, trigger),
      // The trigger travels with the request: the panel opens somewhere else
      // entirely, and closing it has to know which row to hand focus back to
      // (issue #467, code quality review).
      details: () => onOpenDetails?.(apiTarget.kind, target.id, trigger),
      leave: () => setLeavingId(target.id),
    };
    effects[action]();
  }

  const rowActions: RowActionsProps = {
    openTargetKey: openMenuKey,
    onOpenChange: handleMenuOpenChange,
    onAction: handleAction,
  };

  function closeNewConversation() {
    restoreFocusRef.current = true;
    setNewConversationOpen(false);
  }

  function handleDMOpened(id: string) {
    closeNewConversation();
    navigate(`/chat/dm/${encodeURIComponent(id)}`);
    retry();
  }

  // The created channel is opened straight away, but the sidebar list itself
  // comes from the canonical refetch — never from the creation response — so
  // what is listed is always what the server says the user may see, and a new
  // channel lands in "Canais" because that is where the refetch puts it.
  function handleChannelCreated(id: string) {
    closeNewConversation();
    navigate(`/chat/channel/${encodeURIComponent(id)}`);
    retry();
  }

  return (
    <DraftSummariesContext.Provider value={draftSummaries}>
      <aside
        id={chatNavigationId}
        className={`chat-sidebar${compact ? " chat-sidebar--compact" : ""}`}
        aria-label="Navegação do workspace Nchat"
        data-testid="chat-sidebar"
        data-compact={compact ? "true" : undefined}
      >
        <SidebarTop
          searchButtonRef={searchButtonRef}
          onOpenSearch={onOpenSearch}
          newConversationButtonRef={newConversationButtonRef}
          newConversationDisabled={state.status !== "ready"}
          onNewConversation={() => setNewConversationOpen(true)}
        />

        {/* ── Nav ──
          Three product categories, three sections. Channels come from their own
          canonical list; 1:1 conversations and ad-hoc groups are split from the
          single DM list by the server-derived discriminator, so a conversation
          cannot show up twice or land in the wrong section. Nothing is
          classified while loading or on error: the sections only exist once the
          canonical data does. */}
        <div className="chat-sidebar__nav">
          {state.status === "loading" && <LoadingSkeleton />}

          {state.status === "error" && <ErrorState onRetry={retry} />}

          {state.status === "ready" && (
            <>
              <Section
                labelId={CHANNELS_LABEL_ID}
                title="Canais"
                collapsed={channelsCollapsed}
                onToggleCollapse={() => toggleSectionCollapsed("channels")}
                badgeCount={unreadChannelsCount}
              >
                {channelsSectionVisible && (
                  <ChannelsByCategory
                    grouped={visibleChannelGroups}
                    activeChannelId={activeChannelId}
                    onSelect={handleChannelSelect}
                    actions={rowActions}
                    collapsed={collapsedCategories}
                    onToggleCategory={toggleCategory}
                    hideEmptyGroups={channelsCollapsed}
                  />
                )}
              </Section>

              <Section
                labelId={DIRECTS_LABEL_ID}
                title="Mensagens diretas"
                spaced
                collapsed={sectionPrefs.directs.collapsed}
                onToggleCollapse={() => toggleSectionCollapsed("directs")}
                badgeCount={unreadDirects.length}
              >
                {directsSectionVisible && (
                  <DMList
                    dms={visibleDirects}
                    activeDMId={activeDMId}
                    onSelect={handleDMSelect}
                    labelId={DIRECTS_LABEL_ID}
                    emptyMessage="Nenhuma mensagem direta."
                    actions={rowActions}
                    workspaceId={state.status === "ready" ? state.workspaceId : ""}
                  />
                )}
              </Section>

              <Section
                labelId={GROUPS_LABEL_ID}
                title="Grupos"
                spaced
                collapsed={sectionPrefs.groups.collapsed}
                onToggleCollapse={() => toggleSectionCollapsed("groups")}
                badgeCount={unreadGroups.length}
              >
                {groupsSectionVisible && (
                  <DMList
                    dms={visibleGroups}
                    activeDMId={activeDMId}
                    onSelect={handleDMSelect}
                    labelId={GROUPS_LABEL_ID}
                    emptyMessage="Nenhum grupo."
                    actions={rowActions}
                    workspaceId={state.status === "ready" ? state.workspaceId : ""}
                  />
                )}
              </Section>
            </>
          )}
          {actionError && (
            <p className="chat-sidebar__pin-error" role="alert">
              {actionError}
            </p>
          )}
        </div>

        {/* ── Footer ── */}
        <div className="chat-sidebar__footer">
          <FavoritesLink current={location.pathname === "/chat/favorites"} />
          <SidebarNotificationsItem
            userId={readyUserId ?? ""}
            workspaceId={state.status === "ready" ? state.workspaceId : ""}
            compact={compact}
          />
          <SidebarUser workspaceId={state.status === "ready" ? state.workspaceId : ""} />
        </div>
        <SidebarRenameDialog
          channels={channels}
          dms={dms}
          targetId={renamingId}
          onClose={() => setRenamingId(null)}
          onRenameChannel={renameChannel}
          onRenameGroup={renameGroup}
        />
        <SidebarIdentityDialog
          dms={dms}
          targetId={identityDialog.targetId}
          currentUserId={readyUserId}
          onClose={identityDialog.close}
          onSave={setGroupAvatar}
        />
        <SidebarLeaveDialog
          channels={channels}
          dms={dms}
          targetId={leavingId}
          onClose={() => setLeavingId(null)}
          onLeave={leaveConversation}
        />
        {newConversationOpen && state.status === "ready" && (
          <NewConversationDialog
            currentUserId={state.currentUserId}
            workspaceId={state.workspaceId}
            categories={categories || []}
            onClose={closeNewConversation}
            onOpened={handleDMOpened}
            onChannelCreated={handleChannelCreated}
          />
        )}
      </aside>
    </DraftSummariesContext.Provider>
  );
}
