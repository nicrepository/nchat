import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useOutletContext } from "react-router";

import type { AppShellOutletContext } from "../chat/AppShell";
import { BackButton } from "../chat/message-area/ConversationHeader";
import { UserAvatar } from "../chat/UserAvatar";
import { withMessageJump } from "../chat/useConversationTarget";
import { getSessionBoundaryGeneration } from "../lib/authSession";
import {
  fetchNotificationItems,
  markAllNotificationsRead,
  markNotificationRead,
  type NotificationItem,
} from "./notificationCenterApi";
import {
  applyAuthoritativeSummary,
  refreshNotificationSummary,
  useNotificationBadge,
} from "./notificationCenterStore";
import {
  formatRelativeNotificationTime,
  groupNotificationsByDay,
  notificationContextLabel,
  notificationDestination,
  notificationKindMeta,
  notificationPreviewText,
} from "./notificationFormat";
import "./NotificationsCenterPage.css";

type PageStatus = "loading" | "ready" | "error";
type InboxFilter = "unread" | "all";

const INBOX_FETCH_LIMIT = 50;

function NotificationAvatar({
  item,
  workspaceId,
  icon,
  isUrgent,
}: {
  item: NotificationItem;
  workspaceId: string;
  icon: string;
  isUrgent: boolean;
}) {
  const displayName =
    item.senderDisplayName ?? notificationKindMeta(item.kind, item.priority).label;
  return (
    <div className="notifications-center__avatar-wrap" aria-hidden="true">
      <div className="notifications-center__avatar">
        {item.senderDisplayName ? (
          <UserAvatar
            userId={item.senderId ?? ""}
            workspaceId={workspaceId}
            displayName={displayName}
            avatarUrl={item.senderAvatarUrl}
          />
        ) : (
          <span className="material-symbols-outlined notifications-center__avatar-fallback">
            {icon}
          </span>
        )}
      </div>
      <span
        className={`notifications-center__kind-badge${isUrgent ? " notifications-center__kind-badge--urgent" : ""}`}
      >
        <span className="material-symbols-outlined">{icon}</span>
      </span>
    </div>
  );
}

interface NotificationRowProps {
  item: NotificationItem;
  workspaceId: string;
  busy: boolean;
  onOpen: (item: NotificationItem) => void;
  onMarkRead: (id: string) => void;
}

function NotificationRow({ item, workspaceId, busy, onOpen, onMarkRead }: NotificationRowProps) {
  const isUnread = item.readAt === null;
  const meta = notificationKindMeta(item.kind, item.priority);
  const destination = notificationDestination(item);
  const contextLabel = notificationContextLabel(item);
  const preview = notificationPreviewText(item);
  const timeLabel = formatRelativeNotificationTime(item.occurredAt);
  const primaryName = item.senderDisplayName ?? meta.label;
  const actionVerb = item.senderDisplayName ? meta.verb : "";
  const headerLabel = [primaryName, actionVerb, contextLabel].filter(Boolean).join(" ");

  return (
    <li
      className={`notifications-center__item${isUnread ? " notifications-center__item--unread" : ""}${meta.isUrgent && isUnread ? " notifications-center__item--urgent" : ""}`}
      data-testid={`notification-item-${item.id}`}
    >
      <button
        type="button"
        className="notifications-center__row-main"
        disabled={!destination && !isUnread}
        aria-label={`${headerLabel}: ${preview}`}
        onClick={() => onOpen(item)}
      >
        <NotificationAvatar
          item={item}
          workspaceId={workspaceId}
          icon={meta.icon}
          isUrgent={meta.isUrgent}
        />
        <div className="notifications-center__row-content">
          <div className="notifications-center__row-top">
            <span className="notifications-center__row-summary">
              <strong className="notifications-center__sender">{primaryName}</strong>
              {actionVerb && <span className="notifications-center__verb"> {actionVerb}</span>}
              {contextLabel && (
                <span className="notifications-center__context"> {contextLabel}</span>
              )}
            </span>
            <span className="notifications-center__row-meta">
              {timeLabel && <time className="notifications-center__time">{timeLabel}</time>}
              {isUnread && (
                <span className="notifications-center__unread-dot" aria-label="Não lida" />
              )}
            </span>
          </div>
          <p
            className={`notifications-center__preview${item.messageRemoved ? " notifications-center__preview--removed" : ""}`}
          >
            {item.hasAttachments && item.bodyPreview && !item.messageRemoved && (
              <span
                className="material-symbols-outlined notifications-center__attachment-icon"
                aria-hidden="true"
              >
                attach_file
              </span>
            )}
            <span>{preview}</span>
          </p>
        </div>
        {destination && (
          <span
            className="material-symbols-outlined notifications-center__chevron"
            aria-hidden="true"
          >
            chevron_right
          </span>
        )}
      </button>

      {isUnread && (
        <button
          type="button"
          className="notifications-center__dismiss-btn"
          aria-label="Marcar como lida"
          title="Marcar como lida"
          disabled={busy}
          onClick={(event) => {
            event.stopPropagation();
            onMarkRead(item.id);
          }}
        >
          <span className="material-symbols-outlined" aria-hidden="true">
            done
          </span>
        </button>
      )}
    </li>
  );
}

function NotificationsLoadingSkeleton() {
  return (
    <div
      className="notifications-center__skeleton"
      role="status"
      aria-label="Carregando notificações…"
    >
      {[0, 1, 2].map((index) => (
        <div key={index} className="notifications-center__skeleton-row">
          <span className="notifications-center__skeleton-avatar" />
          <div className="notifications-center__skeleton-lines">
            <span className="notifications-center__skeleton-line notifications-center__skeleton-line--short" />
            <span className="notifications-center__skeleton-line" />
          </div>
        </div>
      ))}
    </div>
  );
}

function NotificationsEmptyState({
  filter,
  onShowAll,
}: {
  filter: InboxFilter;
  onShowAll: () => void;
}) {
  return (
    <div className="notifications-center__empty" data-testid="notifications-center-empty">
      <span
        className="material-symbols-outlined notifications-center__empty-icon"
        aria-hidden="true"
      >
        done_all
      </span>
      <p className="notifications-center__empty-title">
        {filter === "unread" ? "Tudo em dia" : "Nenhuma notificação por aqui"}
      </p>
      <p className="notifications-center__empty-desc">
        {filter === "unread"
          ? "Você não tem menções, respostas ou alertas não lidos."
          : "Quando alguém mencionar você ou responder a uma mensagem, aparecerá aqui."}
      </p>
      {filter === "unread" && (
        <button type="button" className="notifications-center__empty-link" onClick={onShowAll}>
          Ver histórico completo
        </button>
      )}
    </div>
  );
}

interface NotificationsCenterBodyProps {
  ownerKey: string;
  workspaceId: string;
}

function NotificationsCenterBody({ ownerKey, workspaceId }: NotificationsCenterBodyProps) {
  const navigate = useNavigate();
  const badge = useNotificationBadge();
  const [filter, setFilter] = useState<InboxFilter>("unread");
  const [status, setStatus] = useState<PageStatus>("loading");
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const loadNotifications = useCallback((activeFilter: InboxFilter) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    fetchNotificationItems(
      { limit: INBOX_FETCH_LIMIT, unreadOnly: activeFilter === "unread" },
      controller.signal,
    ).then(
      (result) => {
        if (controller.signal.aborted) return;
        setItems(result.notifications);
        setStatus("ready");
      },
      () => {
        if (controller.signal.aborted) return;
        setStatus("error");
      },
    );
  }, []);

  useEffect(() => {
    loadNotifications(filter);
    return () => {
      abortRef.current?.abort();
    };
  }, [filter, loadNotifications, ownerKey]);

  function applyLocalRead(notificationId: string) {
    const readAt = new Date().toISOString();
    setItems((prev) =>
      filter === "unread"
        ? prev.filter((entry) => entry.id !== notificationId)
        : prev.map((entry) =>
            entry.id === notificationId && !entry.readAt ? { ...entry, readAt } : entry,
          ),
    );
  }

  function switchFilter(nextFilter: InboxFilter) {
    if (nextFilter === filter) return;
    setStatus("loading");
    setActionError(null);
    setFilter(nextFilter);
  }

  function handleRetry() {
    setStatus("loading");
    setActionError(null);
    loadNotifications(filter);
    void refreshNotificationSummary("manual");
  }

  async function handleMarkRead(notificationId: string) {
    setActionError(null);
    setBusyId(notificationId);
    try {
      const summary = await markNotificationRead(notificationId);
      applyLocalRead(notificationId);
      applyAuthoritativeSummary(summary);
    } catch {
      setActionError("Não foi possível marcar a notificação como lida.");
    } finally {
      setBusyId(null);
    }
  }

  function handleOpenNotification(item: NotificationItem) {
    const destination = notificationDestination(item);
    if (item.readAt === null) {
      applyLocalRead(item.id);
      void markNotificationRead(item.id)
        .then((summary) => {
          applyAuthoritativeSummary(summary);
        })
        .catch(() => {
          void refreshNotificationSummary("manual");
        });
    }
    if (destination) {
      navigate(destination, { state: withMessageJump(null) });
    }
  }

  async function handleMarkAllRead() {
    setActionError(null);
    setMarkingAll(true);
    try {
      const result = await markAllNotificationsRead();
      const readAt = new Date().toISOString();
      setItems((prev) =>
        filter === "unread" ? [] : prev.map((item) => (item.readAt ? item : { ...item, readAt })),
      );
      applyAuthoritativeSummary(result.summary);
    } catch {
      setActionError("Não foi possível marcar todas as notificações como lidas.");
    } finally {
      setMarkingAll(false);
    }
  }

  const unreadCount = badge.status === "ready" ? badge.unreadCount : null;
  const hasUnread = (unreadCount ?? 0) > 0 || items.some((item) => item.readAt === null);
  const groups = useMemo(() => groupNotificationsByDay(items), [items]);

  return (
    <div className="notifications-center__body">
      <div className="notifications-center__toolbar">
        <div
          className="notifications-center__tabs"
          role="tablist"
          aria-label="Filtrar notificações"
        >
          <button
            type="button"
            role="tab"
            aria-selected={filter === "unread"}
            className={`notifications-center__tab${filter === "unread" ? " notifications-center__tab--active" : ""}`}
            onClick={() => switchFilter("unread")}
          >
            <span>Não lidas</span>
            <span className="notifications-center__count" data-testid="notifications-center-unread">
              {unreadCount !== null
                ? `${unreadCount} não ${unreadCount === 1 ? "lida" : "lidas"}`
                : "Central de atenção"}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === "all"}
            className={`notifications-center__tab${filter === "all" ? " notifications-center__tab--active" : ""}`}
            onClick={() => switchFilter("all")}
          >
            Todas
          </button>
        </div>

        {hasUnread && status === "ready" && (
          <button
            type="button"
            className="notifications-center__mark-all-btn"
            disabled={markingAll}
            onClick={() => void handleMarkAllRead()}
          >
            <span className="material-symbols-outlined" aria-hidden="true">
              done_all
            </span>
            <span>{markingAll ? "Marcando…" : "Marcar todas como lidas"}</span>
          </button>
        )}
      </div>

      {actionError && (
        <p className="notifications-center__error" role="alert">
          {actionError}
        </p>
      )}

      {status === "loading" && <NotificationsLoadingSkeleton />}

      {status === "error" && (
        <div className="notifications-center__error-box" role="alert">
          <p>Não foi possível carregar as notificações.</p>
          <button type="button" className="notifications-center__retry-btn" onClick={handleRetry}>
            Tentar novamente
          </button>
        </div>
      )}

      {status === "ready" && items.length === 0 && (
        <NotificationsEmptyState filter={filter} onShowAll={() => switchFilter("all")} />
      )}

      {status === "ready" && items.length > 0 && (
        <div className="notifications-center__groups">
          {groups.map((group) => (
            <section
              key={group.key}
              className="notifications-center__group"
              aria-label={group.label}
            >
              <h2 className="notifications-center__group-label">{group.label}</h2>
              <ul
                className="notifications-center__list"
                aria-label={`Notificações: ${group.label}`}
              >
                {group.items.map((item) => (
                  <NotificationRow
                    key={item.id}
                    item={item}
                    workspaceId={workspaceId}
                    busy={busyId === item.id || markingAll}
                    onOpen={handleOpenNotification}
                    onMarkRead={(id) => void handleMarkRead(id)}
                  />
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

export default function NotificationsCenterPage() {
  const context = useOutletContext<AppShellOutletContext | null>();
  const readyState =
    context !== null && context.state.status === "ready" && !context.confirmingIdentity
      ? context.state
      : null;
  const ownerKey = readyState
    ? `${getSessionBoundaryGeneration()}:${readyState.workspaceId}:${readyState.currentUserId}`
    : null;

  return (
    <section
      className="notifications-center"
      aria-labelledby="notifications-center-title"
      data-testid="notifications-center-page"
    >
      <div className="notifications-center__inner">
        <header className="notifications-center__header">
          {context?.goBack && <BackButton onBack={context.goBack} />}
          <div>
            <h1 id="notifications-center-title" className="notifications-center__title">
              Notificações
            </h1>
            <p className="notifications-center__sub">
              Menções, respostas e mensagens que pedem sua atenção.
            </p>
          </div>
        </header>

        {ownerKey !== null && readyState ? (
          <NotificationsCenterBody
            key={ownerKey}
            ownerKey={ownerKey}
            workspaceId={readyState.workspaceId}
          />
        ) : context?.state.status === "error" ? (
          <div className="notifications-center__error-box" role="alert">
            <p>Não foi possível confirmar a sessão atual.</p>
            <button
              type="button"
              className="notifications-center__retry-btn"
              onClick={() => context.retry()}
            >
              Tentar novamente
            </button>
          </div>
        ) : (
          <NotificationsLoadingSkeleton />
        )}
      </div>
    </section>
  );
}
