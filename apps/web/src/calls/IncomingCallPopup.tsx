import { useRef, useState } from "react";

import { UserAvatar } from "../chat/UserAvatar";
import { RedesignIcon } from "../redesign/RedesignIcon";
import { useAppearance } from "../redesign/useAppearance";
import "./CallPresentation.css";

interface IncomingCallPopupProps {
  name: string;
  userId?: string;
  workspaceId?: string;
  avatarUrl?: string;
  callType: "audio" | "video";
  onAccept: () => unknown;
  onReject: () => unknown;
  identityStatus?: "loading" | "ready" | "error";
  onRetryIdentity?: () => unknown;
}

export default function IncomingCallPopup({
  name,
  userId = "",
  workspaceId = "",
  avatarUrl,
  callType,
  onAccept,
  onReject,
  identityStatus = "ready",
  onRetryIdentity,
}: IncomingCallPopupProps) {
  const retryRef = useRef<Promise<unknown> | null>(null);
  const [retrying, setRetrying] = useState(false);
  const { redesign } = useAppearance();
  const video = callType === "video";
  const retryIdentity = () => {
    if (retryRef.current || !onRetryIdentity) return;
    const operation = Promise.resolve(onRetryIdentity());
    retryRef.current = operation;
    setRetrying(true);
    const clearIfCurrent = () => {
      if (retryRef.current === operation) {
        retryRef.current = null;
        setRetrying(false);
      }
    };
    operation.then(clearIfCurrent, clearIfCurrent);
  };
  return (
    <aside className="incoming-call" role="dialog" aria-modal="false" aria-label="Chamada recebida">
      <div className="incoming-call__identity">
        <div className="incoming-call__avatar" aria-hidden="true">
          <UserAvatar
            userId={userId}
            workspaceId={workspaceId}
            displayName={name}
            avatarUrl={avatarUrl}
            imageClassName="incoming-call__avatar-img"
          />
        </div>
        <div>
          <strong className="incoming-call__name">{name}</strong>
          <span className="incoming-call__type">
            <RedesignIcon name={video ? "videocam" : "call"} />
            {video ? "Chamada de vídeo" : "Chamada de voz"}
          </span>
        </div>
      </div>
      <div className="incoming-call__actions">
        {identityStatus === "loading" ? (
          <span role="status">Preparando chamada…</span>
        ) : identityStatus === "error" ? (
          <>
            <span role="alert">Não foi possível preparar a chamada.</span>
            <button
              type="button"
              className="incoming-call__retry"
              disabled={retrying}
              onClick={retryIdentity}
            >
              Tentar novamente
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="incoming-call__reject"
              aria-label={`Recusar chamada de ${name}`}
              onClick={onReject}
            >
              <RedesignIcon name="call_end" />
              Recusar
            </button>
            <button
              type="button"
              className="incoming-call__accept"
              aria-label={
                video
                  ? `Atender com câmera a chamada de vídeo de ${name}`
                  : `Atender chamada de ${name}`
              }
              onClick={onAccept}
            >
              <RedesignIcon name={video ? "videocam" : "call"} />
              {video && !redesign ? "Atender com câmera" : "Atender"}
            </button>
          </>
        )}
      </div>
      {redesign && video && identityStatus === "ready" && (
        <p className="incoming-call__hint">Sua câmera liga ao atender</p>
      )}
    </aside>
  );
}
