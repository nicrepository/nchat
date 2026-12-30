import { useLayoutEffect, useId, useRef } from "react";
import { Link } from "react-router";

import { fileIconFor } from "../chat/attachmentKinds";
import { resolveAttachmentFormatBadge } from "../chat/attachmentCardModel";
import AttachmentThumbnail from "../chat/AttachmentThumbnail";
import type { ChatOutletContext } from "../chat/ChatShell";
import type { ChannelAttachment, FavoriteItem } from "../chat/chatTypes";
import { formatFileSize } from "../chat/conversationDetailsDisplay";
import RichTextRenderer from "../chat/RichTextRenderer";
import { UserAvatar } from "../chat/UserAvatar";
import { groupFavorites, shortWhen } from "./favoriteGroups";
import "./favorites.css";

/** The favorites in the redesign (issue #1387): who, where, when and what was kept. */

type Conversations = Partial<Pick<ChatOutletContext, "channels" | "dms" | "workspaceId">>;

const Icon = ({ name }: { name: string }) => (
  <span className="material-symbols-outlined" aria-hidden="true">
    {name}
  </span>
);

interface Origin {
  icon: string;
  name: string;
  to: string;
}

/** Where it came from, named from what the sidebar already knows. */
function originOf(item: FavoriteItem, { channels, dms }: Conversations): Origin | null {
  // A removed message is no longer there to be pointed at.
  const target = item.message.isRemoved ? "" : `?message=${encodeURIComponent(item.message.id)}`;
  if (item.channelId) {
    const channel = channels?.find(({ id }) => id === item.channelId);
    return {
      icon: channel?.type === "private" ? "lock" : "tag",
      name: channel?.name ?? "Canal",
      to: `/chat/channel/${encodeURIComponent(item.channelId)}${target}`,
    };
  }
  if (!item.dmConversationId) return null;
  const dm = dms?.find(({ id }) => id === item.dmConversationId);
  const group = dm?.type === "group";
  return {
    icon: group ? "group" : "person",
    name: group ? dm.name : "Conversa direta",
    to: `/chat/dm/${encodeURIComponent(item.dmConversationId)}${target}`,
  };
}

function KeptFile({ attachment }: { attachment: ChannelAttachment }) {
  return (
    <li className="favorite-file">
      <span className="favorite-file__picture">
        <AttachmentThumbnail
          attachment={attachment}
          fallback={<Icon name={fileIconFor(attachment.contentType)} />}
        />
      </span>
      <span className="favorite-file__name">{attachment.filename}</span>
      <span className="favorite-file__meta">
        {resolveAttachmentFormatBadge(attachment)}, {formatFileSize(attachment.size)}
      </span>
    </li>
  );
}

function KeptContent({ item: { message } }: { item: FavoriteItem }) {
  if (message.isRemoved)
    return (
      <p className="favorite-row__note">
        <Icon name="block" />
        Mensagem removida.
      </p>
    );
  const files = message.attachments ?? [];
  if (!message.bodyText && files.length === 0)
    return <p className="favorite-row__note">Sem texto. Abra na conversa para ver o conteúdo.</p>;
  return (
    <>
      {message.bodyText && (
        <div className="favorite-row__text">
          <RichTextRenderer text={message.bodyText} bodyFormat={message.bodyFormat} />
        </div>
      )}
      {files.length > 0 && (
        <ul className="favorite-row__files" aria-label="Anexos">
          {files.map((attachment) => (
            <KeptFile key={attachment.id} attachment={attachment} />
          ))}
        </ul>
      )}
    </>
  );
}

function FavoriteRow({
  item,
  conversations,
  onOpen,
  onRemove,
}: {
  item: FavoriteItem;
  conversations: Conversations;
  onOpen?: () => void;
  onRemove: (item: FavoriteItem) => void;
}) {
  const { message } = item;
  const sender = message.senderDisplayName || message.senderEmail || "Usuário";
  const origin = originOf(item, conversations);
  const whoId = useId();
  return (
    <li className="favorite-row" data-testid="favorite-item" data-favorite-id={message.id}>
      <span className="favorite-row__avatar" aria-hidden="true">
        <UserAvatar
          userId={message.senderId}
          workspaceId={conversations.workspaceId ?? ""}
          displayName={sender}
          avatarUrl={message.senderAvatarUrl}
        />
      </span>
      <div className="favorite-row__head">
        <span id={whoId} className="favorite-row__sender">
          {sender}
        </span>
        <time
          className="favorite-row__time"
          dateTime={message.createdAt}
          title={new Date(message.createdAt).toLocaleString("pt-BR", {
            dateStyle: "long",
            timeStyle: "short",
          })}
        >
          {shortWhen(message.createdAt)}
        </time>
      </div>
      {origin && (
        <span className="favorite-row__origin">
          <Icon name={origin.icon} />
          <span>{origin.name}</span>
        </span>
      )}
      <div className="favorite-row__content">
        <KeptContent item={item} />
      </div>
      <div className="favorite-row__actions">
        {origin && (
          <Link
            to={origin.to}
            className="favorite-row__action"
            aria-describedby={whoId}
            onClick={onOpen}
          >
            <Icon name="chat_bubble" />
            Abrir na conversa
          </Link>
        )}
        <button
          type="button"
          className="favorite-row__action"
          aria-label="Remover dos favoritos"
          aria-describedby={whoId}
          onClick={() => onRemove(item)}
        >
          <Icon name="star" />
          Remover
        </button>
      </div>
    </li>
  );
}

export function FavoriteList({
  items,
  conversations,
  onOpen,
  onRemove,
}: {
  items: FavoriteItem[];
  conversations: Conversations;
  /** Called on the way to a message, before the page is left. */
  onOpen?: () => void;
  onRemove: (item: FavoriteItem) => void;
}) {
  const id = useId();
  return groupFavorites(items).map((group, index) => (
    <section key={group.title} className="favorite-group" aria-labelledby={`${id}-${index}`}>
      <h2 id={`${id}-${index}`}>{group.title}</h2>
      <ul>
        {group.items.map((item) => (
          <FavoriteRow
            key={item.message.id}
            item={item}
            conversations={conversations}
            onOpen={onOpen}
            onRemove={onRemove}
          />
        ))}
      </ul>
    </section>
  ));
}

/** What was just removed, and the way back. The focus of the removed row lands here. */
export function RemovedNotice({
  item,
  busy,
  onUndo,
}: {
  item: FavoriteItem;
  busy: boolean;
  onUndo: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // In the commit that drops the row, so no key press falls between the two; and
  // never from Desfazer back to the notice, if the effect runs twice.
  useLayoutEffect(() => {
    if (!ref.current?.contains(document.activeElement)) ref.current?.focus();
  }, [item]);
  return (
    <div ref={ref} className="favorite-removed" role="status" tabIndex={-1}>
      Removido dos favoritos
      {/* The server keeps no favorite of a message that no longer exists. */}
      {!item.message.isRemoved && (
        <button type="button" aria-disabled={busy} onClick={busy ? undefined : onUndo}>
          Desfazer
        </button>
      )}
    </div>
  );
}
