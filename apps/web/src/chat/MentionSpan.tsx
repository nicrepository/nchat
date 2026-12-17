import { useDirectMessagePending, type DirectMessagePendingSource } from "./directMessage";
import type { MentionType } from "./richTextMarkers";

export interface MentionToken {
  text: string;
  mentionType: MentionType;
  id: string;
}

/**
 * Opt-in "open a DM" affordance for individual user mentions (issue #795).
 *
 * Omitted entirely for `@all`/other non-`"user"` mentions and for a mention
 * of the reader themself — those render as a plain inert `<span>`.
 */
export interface MentionInteraction {
  currentUserId: string;
  onMentionClick: (mentionType: MentionType, id: string) => void;
  pendingSource?: DirectMessagePendingSource;
}

function MentionButton({
  mentionToken,
  mention,
}: {
  /*
    Named `mentionToken` rather than the shorter name: the repository's
    secret-marker check flags `token={...}` in JSX as a possible credential.
  */
  mentionToken: MentionToken;
  mention: MentionInteraction;
}) {
  const pending = useDirectMessagePending(mention.pendingSource, mentionToken.id);
  const activate = () => mention.onMentionClick(mentionToken.mentionType, mentionToken.id);
  return (
    <span
      className="rtr-mention"
      data-mention-type={mentionToken.mentionType}
      data-mention-id={mentionToken.id}
      data-mention-clickable="true"
      role="button"
      tabIndex={0}
      aria-label={`Abrir conversa com ${mentionToken.text}`}
      aria-busy={pending || undefined}
      onClick={activate}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          activate();
        }
      }}
    >
      @{mentionToken.text}
    </span>
  );
}

/**
 * Renders a `@user`, `@channel`, or `@all` mention chip: inert span, or an
 * accessible DM button when `mention` interaction is enabled for another user.
 */
export default function MentionSpan({
  mentionToken,
  mention,
}: {
  mentionToken: MentionToken;
  mention?: MentionInteraction;
}) {
  const clickable =
    mention !== undefined &&
    mentionToken.mentionType === "user" &&
    mentionToken.id !== mention.currentUserId;
  if (!clickable) {
    return (
      <span
        className="rtr-mention"
        data-mention-type={mentionToken.mentionType}
        data-mention-id={mentionToken.id}
      >
        @{mentionToken.text}
      </span>
    );
  }
  return <MentionButton mentionToken={mentionToken} mention={mention} />;
}
