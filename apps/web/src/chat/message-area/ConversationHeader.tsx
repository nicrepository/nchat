/**
 * The conversation header — the channel and DM variants, the details toggle,
 * and the call entry points each of them offers (moved out of ChatMessageArea,
 * issue #834).
 *
 * Everything here answers one question: what the strip above the timeline
 * shows about *this conversation and this reader's relationship to it*. It
 * knows nothing about scrolling, the timeline, or the message list — a change
 * to a header is a change to this file alone.
 */

import { forwardRef, useId, type RefObject } from "react";

import { useMeetingScheduling } from "../../meetings/meetingContext";

import type { ResourceCallHeaderState } from "../../calls/resourceCallTypes";
import type { ChatOutletContext } from "../ChatShell";
import type { DMConversation, DMCounterpart } from "../chatTypes";
import { conversationDetailsPanelId } from "../conversationDetailsDisplay";
import { avatarColorFor } from "../messageDisplay";
import { usePresenceDetail, type PresenceState } from "../presence";
import { describePresence } from "../presenceDescription";
import { presenceNeedsClock, usePresenceClock } from "../usePresenceClock";
import PresenceDot from "../PresenceDot";
import { UserAvatar } from "../UserAvatar";
import { ConversationSize } from "../../redesign/ConversationSize";
import { useAppearance } from "../../redesign/useAppearance";
import type { ConversationDetailsPanelState } from "../useConversationDetailsPanel";
import ChannelIcon from "../ChannelIcon";
import GroupAvatar from "../GroupAvatar";
import { channelAccessibleName } from "../channelIdentity";
import { selectionHeaderClass, type SelectionHeaderState } from "./timeline/useSelectionMode";

interface DetailsToggleProps {
  open: boolean;
  /**
   * Names the control after what it opens: a channel's details, a group's
   * details, or a named person's profile.
   */
  label: string;
  onToggle: () => void;
}

/**
 * The details toggle.
 *
 * A real <button>, so it is reachable and operable by keyboard for free.
 * aria-expanded carries the state and aria-controls points at the panel, which
 * is why each panel needs a stable id rather than a generated one. The ref is
 * what lets the panel hand focus back here when it closes itself.
 *
 * The two variants differ only in their accessible name and the id they point
 * at — the affordance, the icon and the keyboard behaviour are identical, so
 * one component with a discriminator beats two that would drift apart.
 */
const DetailsToggle = forwardRef<HTMLButtonElement, DetailsToggleProps>(function DetailsToggle(
  { open, label, onToggle },
  ref,
) {
  return (
    <div className="chat-msg-area__header-actions">
      <button
        ref={ref}
        type="button"
        className="chat-msg-area__header-btn"
        aria-label={label}
        aria-expanded={open}
        aria-controls={conversationDetailsPanelId}
        onClick={onToggle}
        data-testid="chat-details-toggle"
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          info
        </span>
      </button>
    </div>
  );
});

/**
 * The header's Back (issue #1124), first in the strip, before the identity.
 *
 * Always rendered when the conversation offers a Back, and shown by the
 * stylesheet only where the navigation is a drawer — the one band where the
 * conversation is the whole screen. Above it the sidebar is a column on screen,
 * and a Back would be a second way to a list that is already there. A real
 * <button>, so Enter, Space, a click and a tap are the same activation.
 */
export const BackButton = forwardRef<HTMLButtonElement, { onBack: () => void }>(function BackButton(
  { onBack },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      className="chat-msg-area__header-btn chat-msg-area__header-back"
      aria-label="Voltar"
      title="Voltar"
      onClick={onBack}
      data-testid="chat-header-back"
    >
      <span className="material-symbols-outlined" aria-hidden="true">
        arrow_back
      </span>
    </button>
  );
});

interface DirectCallActionsProps {
  onAudio: () => void;
  onVideo: () => void;
}

/**
 * RF-23 direct 1:1 call entry: audio and video remain distinct call types,
 * each its own icon button (issue #673) — never consolidated into one
 * control or an intermediate type-picker menu.
 */
function DirectCallActions({ onAudio, onVideo }: DirectCallActionsProps) {
  return (
    <div className="chat-msg-area__call-actions">
      <button
        type="button"
        className="chat-msg-area__header-btn"
        aria-label="Iniciar chamada de áudio"
        onClick={onAudio}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          call
        </span>
      </button>
      <button
        type="button"
        className="chat-msg-area__header-btn"
        aria-label="Iniciar chamada de vídeo"
        onClick={onVideo}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          videocam
        </span>
      </button>
    </div>
  );
}

/**
 * RF-24 channel/group entry (issue #540 follow-up). A resource room is one
 * multiparty call, never separate "audio" and "video" rooms, so there is a
 * single action instead of RF-23's two. An icon button (issue #673) rather
 * than the previous "Chamada" text label — the accessible name, disabled
 * state, and onCall action are unchanged.
 */
function ResourceCallAction({ state }: { state: ResourceCallHeaderState }) {
  return (
    <div className="chat-msg-area__call-actions">
      <button
        type="button"
        className="chat-msg-area__header-btn"
        aria-label="Iniciar chamada"
        onClick={state.onCall}
        disabled={Boolean(state.disabled)}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          call
        </span>
      </button>
    </div>
  );
}

/**
 * The redesign's second line under the name (issue #1384): what kind of
 * conversation this is, or how the other person is. Draws nothing without it.
 */
function HeaderTitle({ title, subtitle }: { title: React.ReactNode; subtitle: React.ReactNode }) {
  const { redesign } = useAppearance();
  if (!redesign) return title;
  return (
    <div className="chat-msg-area__header-identity">
      {title}
      {subtitle}
    </div>
  );
}

interface HeaderChannelProps {
  id?: string;
  name: string;
  /** Issue #1024: from the sidebar payload the server already authorised. */
  isPrivate: boolean;
  /** Issue #1124: the Back control, first in the header. */
  back?: React.ReactNode;
  detailsToggle?: React.ReactNode;
  /** RF-24/#622: absent only when this header is not showing a resource call at all (never the case for a channel). */
  resourceCall?: ResourceCallHeaderState;
}

export function HeaderChannel({
  id = "",
  name,
  isPrivate,
  back,
  detailsToggle,
  resourceCall,
}: HeaderChannelProps) {
  return (
    <header className="chat-msg-area__header" data-testid="chat-msg-header">
      {back}
      <span className="chat-msg-area__header-icon" aria-hidden="true">
        <ChannelIcon isPrivate={isPrivate} />
      </span>
      {/* The lock is decorative, so the heading says "privado" in words. */}
      <HeaderTitle
        title={
          <h1
            className="chat-msg-area__header-title"
            aria-label={name ? channelAccessibleName(name, isPrivate) : undefined}
          >
            {name}
          </h1>
        }
        subtitle={
          <p className="chat-msg-area__header-subtitle">
            <ConversationSize
              kind="channel"
              id={id}
              fallback={
                <span aria-hidden="true">{isPrivate ? "Canal privado" : "Canal público"}</span>
              }
            />
          </p>
        }
      />
      {resourceCall && <ResourceCallAction state={resourceCall} />}
      {detailsToggle}
    </header>
  );
}

interface HeaderDMProps {
  id?: string;
  name: string;
  workspaceId?: string;
  /** Same structured counterpart the sidebar uses — never a second request. */
  counterpart?: DMCounterpart;
  /**
   * The conversation as the sidebar holds it (issue #1026). A group is drawn
   * with its own identity, never with a person's avatar or a colour derived
   * from its name.
   */
  conversation?: Pick<DMConversation, "type" | "avatarEmoji">;
  onStartCall?: (targetUserId: string, callType: "audio" | "video") => boolean;
  /**
   * RF-24/#622: a group's shared call room state. Always absent for a 1:1
   * (counterpart set) — issue #622 round 2 requires a direct DM keep exactly
   * Áudio/Vídeo and never show resource-call UI.
   */
  resourceCall?: ResourceCallHeaderState;
  /** A group opens its details, a 1:1 DM opens the other person's profile. */
  detailsToggle?: React.ReactNode;
  /** Issue #1124: the Back control, first in the header. */
  back?: React.ReactNode;
  /** The conversation being read; presence is resolved within it (RF-58). */
  presenceTarget?: string;
}

/**
 * The counterpart's avatar: their picture when it loads, their initials when it
 * does not.
 *
 * A load failure is scoped to the URL that was current when it happened, so a
 * change of src must clear it — otherwise navigating A → B → A would never retry
 * A. This uses React's "adjust state when a prop changes" pattern (reset during
 * render, guarded so it runs ONLY when src actually changes, never every
 * render); an effect would trip react-hooks/set-state-in-effect. An unchanged
 * src that keeps failing stays on the initials fallback.
 */
function HeaderAvatar({
  name,
  counterpart,
  presence,
  workspaceId,
}: {
  name: string;
  counterpart: DMCounterpart | undefined;
  presence: PresenceState;
  workspaceId: string;
}) {
  // Same deterministic colour the sidebar uses for this person, so the initials
  // fallback matches across both surfaces. Keyed on the counterpart user id
  // (stable per person); legacy DMs without a counterpart fall back to the name.
  const color = avatarColorFor(counterpart?.userId ?? name);
  return (
    <div
      className={`chat-msg-area__header-avatar chat-msg-area__header-avatar--${color}`}
      aria-hidden="true"
    >
      <UserAvatar
        userId={counterpart?.userId ?? ""}
        workspaceId={workspaceId}
        displayName={counterpart?.displayName ?? name}
        avatarUrl={counterpart?.avatarUrl}
        presence={presence}
        size="md"
        imageClassName="chat-msg-area__header-avatar-img"
      />
    </div>
  );
}

/**
 * The header's identity: a group's own (GroupAvatar), or the counterpart's.
 * The one place the header tells the two apart, by the server's discriminator.
 */
function DMHeaderAvatar({
  conversation,
  ...person
}: {
  conversation: Pick<DMConversation, "type" | "avatarEmoji"> | undefined;
  name: string;
  counterpart: DMCounterpart | undefined;
  presence: PresenceState;
  workspaceId: string;
}) {
  if (conversation?.type === "group") {
    return <GroupAvatar name={person.name} emoji={conversation.avatarEmoji} size="md" />;
  }
  return <HeaderAvatar {...person} />;
}

export function HeaderDM({
  id = "",
  name,
  workspaceId = "",
  counterpart,
  conversation,
  onStartCall,
  resourceCall,
  detailsToggle,
  back,
  presenceTarget,
}: HeaderDMProps) {
  const detail = usePresenceDetail(counterpart?.userId, presenceTarget);
  const presence = detail.state;
  const now = usePresenceClock(presenceNeedsClock(presence));
  const { redesign } = useAppearance();
  // The header states the status in words as well: this is the surface a reader
  // is looking at while writing to this person, so "Ausente" being discoverable
  // without hovering a 9px dot is the point.
  const status = presence !== "unknown" && (
    <span
      className={`chat-msg-area__header-presence chat-msg-area__header-presence--${presence}`}
      data-testid="chat-msg-header-presence"
    >
      {redesign && <PresenceDot state={presence} inline />}
      {describePresence(detail, now)}
    </span>
  );

  return (
    <header className="chat-msg-area__header" data-testid="chat-msg-header">
      {back}
      <DMHeaderAvatar
        conversation={conversation}
        name={name}
        counterpart={counterpart}
        presence={presence}
        workspaceId={workspaceId}
      />
      <HeaderTitle
        title={<h1 className="chat-msg-area__header-title">{name}</h1>}
        subtitle={
          conversation?.type === "group" ? (
            <p className="chat-msg-area__header-subtitle">
              <ConversationSize kind="dm" id={id} fallback="Grupo" />
            </p>
          ) : (
            status
          )
        }
      />
      {!redesign && status}
      {counterpart && onStartCall && (
        <DirectCallActions
          onAudio={() => onStartCall(counterpart.userId, "audio")}
          onVideo={() => onStartCall(counterpart.userId, "video")}
        />
      )}
      {!counterpart && resourceCall && <ResourceCallAction state={resourceCall} />}
      {detailsToggle}
    </header>
  );
}

/**
 * The header while a message is selected on touch (CQR R3 of issue #1238): a
 * contextual mode, in place of the conversation's controls rather than over
 * them, so nothing stays drawn — and seemingly operable — under it. A labelled
 * group with the way back, which ends the selection and restores the controls,
 * and the selected message's actions, which open the very menu its long press
 * opens. The same strip and test id, so the layout below never moves.
 */
export function SelectionHeader({ selection }: { selection: SelectionHeaderState }) {
  const labelId = useId();
  return (
    <header
      className={`chat-msg-area__header ${selectionHeaderClass}`}
      data-testid="chat-msg-header"
    >
      <div className="chat-msg-area__selection" role="group" aria-labelledby={labelId}>
        <button
          type="button"
          className="chat-msg-area__header-btn"
          aria-label="Cancelar seleção"
          title="Cancelar seleção"
          onClick={selection.onCancel}
          data-testid="chat-selection-cancel"
        >
          <span className="material-symbols-outlined" aria-hidden="true">
            close
          </span>
        </button>
        <span id={labelId} className="chat-msg-area__header-title">
          Mensagem selecionada
        </span>
        <button
          type="button"
          className="chat-msg-area__header-btn"
          aria-label="Ações da mensagem"
          aria-expanded={selection.menuOpen}
          aria-controls={selection.menuOpen ? selection.menuId : undefined}
          onClick={(event) => selection.onToggleMenu(event.currentTarget)}
          data-testid="chat-selection-actions"
        >
          <span className="material-symbols-outlined" aria-hidden="true">
            more_vert
          </span>
        </button>
      </div>
    </header>
  );
}

interface ConversationHeaderProps {
  targetId?: string;
  kind: "channel" | "dm";
  workspaceId: string;
  name: string;
  /** Only meaningful for a channel. */
  isPrivate: boolean;
  counterpart: DMCounterpart | undefined;
  conversation?: Pick<DMConversation, "type" | "avatarEmoji">;
  presenceTarget: string | undefined;
  onStartCall: ChatOutletContext["startCall"];
  resourceCall: ResourceCallHeaderState | undefined;
  details: ConversationDetailsPanelState;
  detailsToggleRef: RefObject<HTMLButtonElement | null>;
  /** Issue #1124: absent, the header offers no Back. */
  onBack?: () => void;
  backRef?: RefObject<HTMLButtonElement | null>;
  /** Issue #1238: a message is selected on touch; the header is in its mode. */
  selection?: SelectionHeaderState;
}

/** The channel or DM header, and the details control both of them offer. */
export default function ConversationHeader({
  targetId,
  kind,
  workspaceId,
  name,
  isPrivate,
  counterpart,
  conversation,
  presenceTarget,
  onStartCall,
  resourceCall,
  details,
  detailsToggleRef,
  onBack,
  backRef,
  selection,
}: ConversationHeaderProps) {
  const openScheduling = useMeetingScheduling();
  if (selection) return <SelectionHeader selection={selection} />;
  const scheduleAction =
    openScheduling && targetId ? (
      <button
        type="button"
        className="chat-msg-area__header-btn"
        aria-label="Agendar reunião"
        title="Agendar reunião"
        onClick={(event) => openScheduling(kind, targetId, event.currentTarget)}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          calendar_add_on
        </span>
      </button>
    ) : null;
  const back = onBack ? <BackButton ref={backRef} onBack={onBack} /> : undefined;
  const detailsToggle = details.supportsDetails ? (
    <DetailsToggle
      ref={detailsToggleRef}
      open={details.showDetails}
      label={details.toggleLabel}
      onToggle={details.toggle}
    />
  ) : undefined;
  if (kind === "channel") {
    return (
      <HeaderChannel
        id={targetId}
        name={name}
        isPrivate={isPrivate}
        resourceCall={resourceCall}
        back={back}
        detailsToggle={
          <>
            {scheduleAction}
            {detailsToggle}
          </>
        }
      />
    );
  }
  return (
    <HeaderDM
      id={targetId}
      name={name}
      workspaceId={workspaceId}
      counterpart={counterpart}
      conversation={conversation}
      presenceTarget={presenceTarget}
      onStartCall={onStartCall}
      resourceCall={resourceCall}
      back={back}
      detailsToggle={
        <>
          {scheduleAction}
          {detailsToggle}
        </>
      }
    />
  );
}
