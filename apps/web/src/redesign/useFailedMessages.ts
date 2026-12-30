import { useState } from "react";

import { deleteAttachmentDraft } from "../chat/filesApi";
import type { MessagePriorityIntent } from "../chat/messagePriority";
import { sendErrorMessage } from "../chat/messages/composerReducer";
import type { ConversationDraftsApi, SendAttempt } from "../chat/useConversationDrafts";
import type { FailedSend } from "../chat/useFailedSends";
import type { UseMessagesResult } from "../chat/useMessages";
import { useAppearance } from "./useAppearance";

const none: readonly FailedSend[] = [];

interface Options {
  drafts: ConversationDraftsApi;
  conversationKey: string;
  sendMessage: UseMessagesResult["sendMessage"];
  /** The router state behind the quote being sent, if any. */
  reference: unknown;
  /** Puts the reply and the quote of the draft on screen, or takes them off. */
  showReply: (messageId: string | null) => void;
  showReference: (reference: unknown) => void;
}

export interface FailedMessagesControl {
  items: readonly FailedSend[];
  /** What the notice strip still has to say: a failure shown on its message is not said twice. */
  noticeOf: (sendError: string | null) => string | null;
  onUnsent: ((attempt: SendAttempt, error: unknown) => boolean) | undefined;
  onRetry: (failed: FailedSend) => Promise<void>;
  onEdit: (failed: FailedSend) => void;
  onDelete: (failed: FailedSend) => void;
  reopenedPriority: { priority: MessagePriorityIntent } | null;
}

/** The messages of this conversation that did not go out (issue #1397). New look only. */
export function useFailedMessages({
  drafts,
  conversationKey,
  sendMessage,
  reference,
  showReply,
  showReference,
}: Options): FailedMessagesControl {
  const { redesign } = useAppearance();
  const [reopened, setReopened] = useState<{ priority: MessagePriorityIntent } | null>(null);
  const items = drafts.failedSends.get(conversationKey) ?? none;

  const onUnsent = (attempt: SendAttempt, error: unknown) => {
    if (!drafts.keepFailedSend(attempt, error, reference)) return false;
    showReply(drafts.getDraft(conversationKey)?.replyToMessageId ?? null);
    if (reference) showReference(null);
    return true;
  };

  const onRetry = async ({ message }: FailedSend) => {
    const update = (patch: Partial<FailedSend>) =>
      drafts.updateFailedSend(conversationKey, message.key, patch);
    update({ retrying: true });
    try {
      const { body, referencedMessageId, attachmentIds, priority } = message;
      const result = await sendMessage(body, referencedMessageId, attachmentIds, priority, message);
      if (result.status === "sent") drafts.removeFailedSend(conversationKey, message.key);
      else update({ retrying: false });
    } catch (error) {
      update({ retrying: false, error });
    }
  };

  const onEdit = (failed: FailedSend) => {
    drafts.reopenFailedSend(conversationKey, failed);
    showReply(drafts.getDraft(conversationKey)?.replyToMessageId ?? null);
    if (failed.reference) showReference(failed.reference);
    setReopened({ priority: failed.message.priority });
  };

  const onDelete = ({ message }: FailedSend) => {
    drafts.removeFailedSend(conversationKey, message.key);
    // Best effort, like removing a file from the composer: a leftover expires by itself.
    for (const id of message.attachmentIds ?? []) {
      void deleteAttachmentDraft(id).catch(() => undefined);
    }
  };

  return {
    items: redesign ? items : none,
    noticeOf: (sendError) =>
      items.some(({ error }) => sendErrorMessage(error) === sendError) ? null : sendError,
    onUnsent: redesign ? onUnsent : undefined,
    onRetry,
    onEdit,
    onDelete,
    reopenedPriority: reopened,
  };
}
