import { RedesignIcon } from "./RedesignIcon";

export type CallStageStatus = "connecting" | "connected" | "reconnecting" | "failed";

const PROGRESS = {
  connecting: { icon: "sync", text: "Conectando…" },
  reconnecting: { icon: "sync_problem", text: "Reconectando… Você continua na chamada." },
};

/**
 * What the call is doing while it is not simply running (issue #1388). The
 * region is always there, so a reader hears the change; the controls stay
 * where they are.
 */
export function CallNotice({
  status,
  error,
  onRetry,
}: {
  status: CallStageStatus;
  error?: string | null;
  onRetry?: () => unknown;
}) {
  const progress =
    status === "connecting" || status === "reconnecting" ? PROGRESS[status] : undefined;
  return (
    <div className="call-notice">
      <p className="call-notice__progress" role="status">
        {progress && (
          <>
            <RedesignIcon name={progress.icon} />
            {progress.text}
          </>
        )}
      </p>
      {status === "failed" && (
        <div className="call-notice__failure" role="alert">
          <RedesignIcon name="warning" />
          <div>
            <strong>Não foi possível conectar</strong>
            <p>{error || "Verifique sua rede e a permissão do microfone."}</p>
          </div>
          {onRetry && (
            <button type="button" onClick={onRetry}>
              <RedesignIcon name="refresh" />
              Tentar novamente
            </button>
          )}
        </div>
      )}
    </div>
  );
}
