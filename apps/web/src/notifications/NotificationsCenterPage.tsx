import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useOutletContext } from "react-router";

import type { AppShellOutletContext } from "../chat/AppShell";
import { BackButton } from "../chat/message-area/ConversationHeader";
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
import "./NotificationsCenterPage.css";

type PageStatus = "loading" | "ready" | "error";

const KIND_LABELS: Record<string, string> = {
  mention: "Você foi mencionado",
  reply: "Nova resposta para sua mensagem",
  direct_message: "Nova mensagem direta",
  urgent_reminder: "Lembrete de mensagem urgente",
  call: "Atividade de chamada",
  reaction: "Reação na sua mensagem",
};

function kindLabel(kind: string): string {
  return KIND_LABELS[kind] ?? "Atividade relevante";
}

function conversationDestination(item: NotificationItem): { to: string; label: string } | null {
  if (item.channelId) {
    return { to: `/chat/channel/${encodeURIComponent(item.channelId)}`, label: "Abrir canal" };
  }
  if (item.dmConversationId) {
    return { to: `/chat/dm/${encodeURIComponent(item.dmConversationId)}`, label: "Abrir conversa" };
  }
  return null;
}

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
}

interface NotificationsCenterBodyProps {
  ownerKey: string;
}

function NotificationsCenterBody({ ownerKey }: NotificationsCenterBodyProps) {
  const badge = useNotificationBadge();
  const [status, setStatus] = useState<PageStatus>("loading");
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const loadNotifications = useCallback(() => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    fetchNotificationItems({ limit: 30 }, controller.signal).then(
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
    loadNotifications();
    return () => {
      abortRef.current?.abort();
    };
  }, [loadNotifications, ownerKey]);

  function handleRetry() {
    setStatus("loading");
    setActionError(null);
    loadNotifications();
    void refreshNotificationSummary("manual");
  }

  async function handleMarkRead(notificationId: string) {
    setActionError(null);
    setBusyId(notificationId);
    try {
      const summary = await markNotificationRead(notificationId);
      const readAt = new Date().toISOString();
      setItems((prev) =>
        prev.map((item) =>
          item.id === notificationId && !item.readAt ? { ...item, readAt } : item,
        ),
      );
      applyAuthoritativeSummary(summary);
    } catch {
      setActionError("Não foi possível marcar a notificação como lida.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleMarkAllRead() {
    setActionError(null);
    setMarkingAll(true);
    try {
      const result = await markAllNotificationsRead();
      const readAt = new Date().toISOString();
      setItems((prev) => prev.map((item) => (item.readAt ? item : { ...item, readAt })));
      applyAuthoritativeSummary(result.summary);
    } catch {
      setActionError("Não foi possível marcar todas as notificações como lidas.");
    } finally {
      setMarkingAll(false);
    }
  }

  const hasUnread = (badge.unreadCount ?? 0) > 0 || items.some((item) => item.readAt === null);

  return (
    <div className="notifications-center__body">
      <div className="notifications-center__toolbar">
        <span className="notifications-center__count" data-testid="notifications-center-unread">
          {badge.status === "ready" && badge.unreadCount !== null
            ? `${badge.unreadCount} não ${badge.unreadCount === 1 ? "lida" : "lidas"}`
            : "Central de atenção"}
        </span>
        {hasUnread && status === "ready" && (
          <button
            type="button"
            className="notifications-center__mark-all-btn"
            disabled={markingAll}
            onClick={() => void handleMarkAllRead()}
          >
            {markingAll ? "Marcando…" : "Marcar todas como lidas"}
          </button>
        )}
      </div>

      {actionError && (
        <p className="notifications-center__error" role="alert">
          {actionError}
        </p>
      )}

      {status === "loading" && (
        <p className="notifications-center__status" role="status">
          Carregando notificações…
        </p>
      )}

      {status === "error" && (
        <div className="notifications-center__error-box" role="alert">
          <p>Não foi possível carregar as notificações.</p>
          <button type="button" className="notifications-center__retry-btn" onClick={handleRetry}>
            Tentar novamente
          </button>
        </div>
      )}

      {status === "ready" && items.length === 0 && (
        <p className="notifications-center__empty" data-testid="notifications-center-empty">
          Nenhuma notificação relevante no momento.
        </p>
      )}

      {status === "ready" && items.length > 0 && (
        <ul className="notifications-center__list" aria-label="Notificações">
          {items.map((item) => {
            const dest = conversationDestination(item);
            const isUnread = item.readAt === null;
            return (
              <li
                key={item.id}
                className={`notifications-center__item${isUnread ? " notifications-center__item--unread" : ""}`}
                data-testid={`notification-item-${item.id}`}
              >
                <div className="notifications-center__item-info">
                  <div className="notifications-center__item-title">
                    {isUnread && (
                      <span className="notifications-center__unread-dot" aria-label="Não lida" />
                    )}
                    <span>{kindLabel(item.kind)}</span>
                  </div>
                  <span className="notifications-center__item-time">
                    {formatTimestamp(item.occurredAt)}
                  </span>
                </div>
                <div className="notifications-center__item-actions">
                  {dest && (
                    <Link to={dest.to} className="notifications-center__open-link">
                      {dest.label}
                    </Link>
                  )}
                  {isUnread && (
                    <button
                      type="button"
                      className="notifications-center__read-btn"
                      disabled={busyId === item.id || markingAll}
                      onClick={() => void handleMarkRead(item.id)}
                    >
                      Marcar como lida
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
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
      <header className="notifications-center__header">
        {context?.goBack && <BackButton onBack={context.goBack} />}
        <div>
          <h1 id="notifications-center-title" className="notifications-center__title">
            Notificações
          </h1>
          <p className="notifications-center__sub">
            Menções, respostas e eventos que exigem sua atenção.
          </p>
        </div>
      </header>

      {ownerKey !== null ? (
        <NotificationsCenterBody key={ownerKey} ownerKey={ownerKey} />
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
        <p className="notifications-center__status" role="status">
          Carregando notificações…
        </p>
      )}
    </section>
  );
}
