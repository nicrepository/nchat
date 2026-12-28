import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiRequestError } from "../lib/api";
import {
  WEBHOOK_EVENT_OPTIONS,
  createConversationWebhook,
  decideDMWebhookConsent,
  deleteConversationWebhook,
  listConversationWebhooks,
  rotateConversationWebhookSecret,
  testConversationWebhook,
  updateConversationWebhook,
  type ConversationWebhook,
  type ListWebhooksResult,
  type ManualWebhookTestResult,
  type WebhookConversationKind,
  type WebhookDirection,
  type WebhookSecretReveal,
} from "./webhookApi";
import "./ConversationWebhooksSection.css";

interface Props {
  kind: WebhookConversationKind;
  conversationId: string;
}

function statusDisplay(hook: ConversationWebhook): {
  icon: string;
  label: string;
  toneClass: string;
} {
  if (hook.consentStatus === "pending") {
    return {
      icon: "hourglass_top",
      label: "Aguardando consentimento",
      toneClass: "chat-webhooks__status--warn",
    };
  }
  if (hook.consentStatus === "revoked") {
    return {
      icon: "block",
      label: "Consentimento revogado",
      toneClass: "chat-webhooks__status--off",
    };
  }
  if (hook.health === "auto_disabled") {
    return {
      icon: "error",
      label: "Desabilitado por falhas",
      toneClass: "chat-webhooks__status--warn",
    };
  }
  if (!hook.enabled) {
    return {
      icon: "pause_circle",
      label: "Pausado",
      toneClass: "chat-webhooks__status--off",
    };
  }
  if (hook.health === "failing") {
    return {
      icon: "warning",
      label: "Com falhas",
      toneClass: "chat-webhooks__status--warn",
    };
  }
  return {
    icon: "check_circle",
    label: "Ativo",
    toneClass: "chat-webhooks__status--ok",
  };
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiRequestError && err.message) return err.message;
  return fallback;
}

function IntegrationIndicator({ state }: { state: ListWebhooksResult }) {
  if (state.activeCount === 0 && state.pendingConsentCount === 0) return null;
  const dmClass = state.isDM ? " chat-webhooks__indicator--dm" : "";
  return (
    <div
      className={`chat-webhooks__indicator${dmClass}`}
      role="status"
      data-testid="chat-webhooks-active-indicator"
    >
      <span className="material-symbols-outlined" aria-hidden="true">
        webhook
      </span>
      <span>
        {state.activeCount > 0
          ? `${state.activeCount} integração(ões) ativa(s) nesta conversa`
          : `${state.pendingConsentCount} integração(ões) aguardando consentimento`}
        {state.isDM ? " (mensagens podem ser integradas externamente)" : ""}
      </span>
    </div>
  );
}

function SecretBanner({ reveal, onClose }: { reveal: WebhookSecretReveal; onClose: () => void }) {
  const [copied, setCopied] = useState<"secret" | "url" | null>(null);
  function copyText(value: string, kind: "secret" | "url") {
    void navigator.clipboard?.writeText(value);
    setCopied(kind);
  }
  return (
    <div
      className="chat-webhooks__secret-banner"
      role="region"
      aria-label="Segredo do webhook"
      data-testid="chat-webhook-secret-reveal"
    >
      <strong>Copie o segredo agora — ele não será exibido novamente.</strong>
      <div className="chat-webhooks__secret-row">
        <code className="chat-webhooks__code" data-testid="chat-webhook-secret-value">
          {reveal.secret}
        </code>
        <button
          type="button"
          className="chat-webhooks__btn"
          onClick={() => copyText(reveal.secret, "secret")}
        >
          {copied === "secret" ? "Copiado" : "Copiar segredo"}
        </button>
      </div>
      {reveal.incomingUrl && (
        <div className="chat-webhooks__secret-row">
          <code className="chat-webhooks__code" data-testid="chat-webhook-incoming-url">
            {reveal.incomingUrl}
          </code>
          <button
            type="button"
            className="chat-webhooks__btn"
            onClick={() => copyText(reveal.incomingUrl ?? "", "url")}
          >
            {copied === "url" ? "Copiada" : "Copiar URL"}
          </button>
        </div>
      )}
      <div className="chat-webhooks__actions">
        <button type="button" className="chat-webhooks__btn" onClick={onClose}>
          Entendi, fechar
        </button>
      </div>
    </div>
  );
}

function WebhookCreateForm({
  isDM,
  submitting,
  onSubmit,
  onCancel,
}: {
  isDM: boolean;
  submitting: boolean;
  onSubmit: (payload: {
    direction: WebhookDirection;
    name: string;
    targetUrl?: string;
    events?: string[];
    allowMassMentions?: boolean;
  }) => Promise<void>;
  onCancel: () => void;
}) {
  const [direction, setDirection] = useState<WebhookDirection>("incoming");
  const [name, setName] = useState("");
  const [targetUrl, setTargetUrl] = useState("");
  const [events, setEvents] = useState<string[]>(["message.created"]);
  const [allowMassMentions, setAllowMassMentions] = useState(false);
  const [formError, setFormError] = useState("");

  function toggleEvent(value: string) {
    setEvents((prev) =>
      prev.includes(value) ? prev.filter((item) => item !== value) : [...prev, value],
    );
  }

  function handleDirectionChange(next: WebhookDirection) {
    setDirection(next);
    if (next !== "incoming") {
      setAllowMassMentions(false);
    }
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setFormError("");
    if (!name.trim()) {
      setFormError("Informe o nome da integração.");
      return;
    }
    if (direction === "outgoing" && (!targetUrl.trim() || events.length === 0)) {
      setFormError("Informe a URL HTTPS e selecione ao menos um evento.");
      return;
    }
    await onSubmit({
      direction,
      name: name.trim(),
      ...(direction === "incoming" && !isDM && allowMassMentions
        ? { allowMassMentions: true }
        : {}),
      ...(direction === "outgoing" ? { targetUrl: targetUrl.trim(), events } : {}),
    });
  }

  return (
    <form
      className="chat-webhooks__form"
      onSubmit={(e) => void handleSubmit(e)}
      data-testid="chat-webhook-create-form"
    >
      {isDM && (
        <span className="chat-webhooks__meta">
          Em DMs, a integração só fica ativa após aprovação da outra pessoa participante.
        </span>
      )}
      <label className="chat-webhooks__field">
        Tipo de webhook
        <select
          className="chat-webhooks__input"
          value={direction}
          onChange={(e) => handleDirectionChange(e.target.value as WebhookDirection)}
          aria-label="Tipo de webhook"
        >
          <option value="incoming">Entrada (Incoming)</option>
          <option value="outgoing">Saída (Outgoing)</option>
        </select>
      </label>
      <label className="chat-webhooks__field">
        Nome da integração
        <input
          className="chat-webhooks__input"
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Ex.: GitHub, CI/CD"
          maxLength={80}
        />
      </label>
      {direction === "incoming" && !isDM && (
        <label className="chat-webhooks__toggle-field">
          <input
            type="checkbox"
            checked={allowMassMentions}
            onChange={(e) => setAllowMassMentions(e.target.checked)}
            data-testid="chat-webhook-allow-mass-mentions"
          />
          <span className="chat-webhooks__toggle-copy">
            <span className="chat-webhooks__toggle-title">Permitir menções em massa (@all)</span>
            <span className="chat-webhooks__toggle-hint">
              Desativado por padrão. Quando ativo, a integração pode notificar todos os membros
              desta conversa.
            </span>
          </span>
        </label>
      )}
      {direction === "outgoing" && (
        <>
          <label className="chat-webhooks__field">
            URL de destino (HTTPS)
            <input
              className="chat-webhooks__input"
              type="url"
              value={targetUrl}
              onChange={(e) => setTargetUrl(e.target.value)}
              placeholder="https://exemplo.com/webhook"
            />
          </label>
          <fieldset className="chat-webhooks__events">
            <legend className="chat-webhooks__field">Eventos assinados</legend>
            {WEBHOOK_EVENT_OPTIONS.map((opt) => (
              <label key={opt.value} className="chat-webhooks__event-option">
                <input
                  type="checkbox"
                  checked={events.includes(opt.value)}
                  onChange={() => toggleEvent(opt.value)}
                />
                <span>{opt.label}</span>
              </label>
            ))}
          </fieldset>
        </>
      )}
      {formError && (
        <p className="chat-webhooks__error" role="alert">
          {formError}
        </p>
      )}
      <div className="chat-webhooks__actions">
        <button
          type="submit"
          className="chat-webhooks__btn chat-webhooks__btn--primary"
          disabled={submitting}
        >
          {submitting ? "Criando…" : "Criar webhook"}
        </button>
        <button type="button" className="chat-webhooks__btn" onClick={onCancel}>
          Cancelar
        </button>
      </div>
    </form>
  );
}

type WebhookConfirmKind = "rotate" | "delete";

const CONFIRM_COPY: Record<
  WebhookConfirmKind,
  { ariaLabel: string; message: string; confirmLabel: string }
> = {
  rotate: {
    ariaLabel: "Confirmar rotação",
    message: "O segredo anterior deixará de funcionar imediatamente após a rotação.",
    confirmLabel: "Confirmar rotação",
  },
  delete: {
    ariaLabel: "Confirmar exclusão",
    message: "Excluir esta integração interrompe entregas imediatamente.",
    confirmLabel: "Confirmar exclusão",
  },
};

function formatTestResult(res: ManualWebhookTestResult): string {
  const statusText = res.success ? "sucesso" : "falha";
  const detail = res.error ? `, ${res.error}` : "";
  return `Teste manual: ${statusText} (HTTP ${res.statusCode ?? 0}, ${res.latencyMs}ms${detail})`;
}

function WebhookCardMeta({
  hook,
  testResult,
}: {
  hook: ConversationWebhook;
  testResult?: ManualWebhookTestResult;
}) {
  const directionLabel = hook.direction === "incoming" ? "Entrada (Incoming)" : "Saída (Outgoing)";
  const deliveryError = hook.lastDeliveryError ? ` (${hook.lastDeliveryError})` : "";

  return (
    <>
      <span className="chat-webhooks__meta">
        {directionLabel} · Segredo <code>{hook.credentialHint}</code>
        {hook.direction === "incoming" && hook.allowMassMentions && (
          <span className="chat-webhooks__badge" title="Esta integração pode usar @all">
            @all permitido
          </span>
        )}
      </span>
      {hook.targetUrl && <span className="chat-webhooks__meta">{hook.targetUrl}</span>}
      {hook.events.length > 0 && (
        <span className="chat-webhooks__meta">Eventos: {hook.events.join(", ")}</span>
      )}
      {hook.lastDeliveryAt && (
        <span className="chat-webhooks__meta">
          Última entrega: {hook.lastDeliveryStatus ?? "erro"}
          {deliveryError}
        </span>
      )}
      {hook.nextRetryAt && (
        <span className="chat-webhooks__meta">
          Próximo retry: {new Date(hook.nextRetryAt).toLocaleString("pt-BR")}
        </span>
      )}
      {testResult && (
        <span className="chat-webhooks__meta" role="status" data-testid="chat-webhook-test-result">
          {formatTestResult(testResult)}
        </span>
      )}
    </>
  );
}

function WebhookConsentActions({
  hook,
  busy,
  onConsent,
}: {
  hook: ConversationWebhook;
  busy: boolean;
  onConsent: (hook: ConversationWebhook, approved: boolean) => void;
}) {
  if (!hook.canDecideConsent) return null;
  if (hook.consentStatus === "pending") {
    return (
      <>
        <button
          type="button"
          className="chat-webhooks__btn chat-webhooks__btn--primary"
          disabled={busy}
          onClick={() => onConsent(hook, true)}
        >
          Aprovar integração
        </button>
        <button
          type="button"
          className="chat-webhooks__btn chat-webhooks__btn--danger"
          disabled={busy}
          onClick={() => onConsent(hook, false)}
        >
          Recusar
        </button>
      </>
    );
  }
  if (hook.consentStatus === "approved") {
    return (
      <button
        type="button"
        className="chat-webhooks__btn chat-webhooks__btn--danger"
        disabled={busy}
        onClick={() => onConsent(hook, false)}
      >
        Revogar consentimento
      </button>
    );
  }
  return null;
}

function WebhookConfirmDialog({
  kind,
  busy,
  onConfirm,
  onCancel,
}: {
  kind: WebhookConfirmKind;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const copy = CONFIRM_COPY[kind];
  return (
    <div className="chat-webhooks__confirm" role="alertdialog" aria-label={copy.ariaLabel}>
      <span>{copy.message}</span>
      <div className="chat-webhooks__actions">
        <button
          type="button"
          className="chat-webhooks__btn chat-webhooks__btn--danger"
          disabled={busy}
          onClick={onConfirm}
        >
          {copy.confirmLabel}
        </button>
        <button type="button" className="chat-webhooks__btn" onClick={onCancel}>
          Cancelar
        </button>
      </div>
    </div>
  );
}

function WebhookCardActions({
  hook,
  isDM,
  busy,
  onToggle,
  onToggleMassMentions,
  onTest,
  onConsent,
  onRequestConfirm,
}: {
  hook: ConversationWebhook;
  isDM: boolean;
  busy: boolean;
  onToggle: (hook: ConversationWebhook) => void;
  onToggleMassMentions: (hook: ConversationWebhook) => void;
  onTest: (hook: ConversationWebhook) => void;
  onConsent: (hook: ConversationWebhook, approved: boolean) => void;
  onRequestConfirm: (action: WebhookConfirmKind) => void;
}) {
  const canTest = hook.canEdit && hook.direction === "outgoing";
  const canConfigureMassMentions = hook.canEdit && hook.direction === "incoming" && !isDM;
  return (
    <div className="chat-webhooks__actions">
      <WebhookConsentActions hook={hook} busy={busy} onConsent={onConsent} />
      <button
        type="button"
        className="chat-webhooks__btn"
        disabled={busy}
        onClick={() => onToggle(hook)}
      >
        {hook.enabled ? "Desabilitar" : "Habilitar"}
      </button>
      {canConfigureMassMentions && (
        <button
          type="button"
          className="chat-webhooks__btn"
          disabled={busy}
          aria-pressed={hook.allowMassMentions}
          data-testid={`chat-webhook-mass-mentions-${hook.id}`}
          onClick={() => onToggleMassMentions(hook)}
        >
          {hook.allowMassMentions ? "Bloquear @all" : "Permitir @all"}
        </button>
      )}
      {canTest && (
        <button
          type="button"
          className="chat-webhooks__btn"
          disabled={busy}
          onClick={() => onTest(hook)}
        >
          Enviar evento de teste
        </button>
      )}
      {hook.canEdit && (
        <button
          type="button"
          className="chat-webhooks__btn"
          disabled={busy}
          onClick={() => onRequestConfirm("rotate")}
        >
          Rotacionar segredo
        </button>
      )}
      {hook.canDelete && (
        <button
          type="button"
          className="chat-webhooks__btn chat-webhooks__btn--danger"
          disabled={busy}
          onClick={() => onRequestConfirm("delete")}
        >
          Excluir
        </button>
      )}
    </div>
  );
}

function WebhookCard({
  hook,
  isDM,
  busy,
  testResult,
  onToggle,
  onToggleMassMentions,
  onRotate,
  onDelete,
  onTest,
  onConsent,
}: {
  hook: ConversationWebhook;
  isDM: boolean;
  busy: boolean;
  testResult?: ManualWebhookTestResult;
  onToggle: (hook: ConversationWebhook) => void;
  onToggleMassMentions: (hook: ConversationWebhook) => void;
  onRotate: (hook: ConversationWebhook) => void;
  onDelete: (hook: ConversationWebhook) => void;
  onTest: (hook: ConversationWebhook) => void;
  onConsent: (hook: ConversationWebhook, approved: boolean) => void;
}) {
  const [confirmAction, setConfirmAction] = useState<WebhookConfirmKind | null>(null);
  const status = statusDisplay(hook);

  return (
    <li className="chat-webhooks__card" data-testid={`chat-webhook-card-${hook.id}`}>
      <div className="chat-webhooks__card-head">
        <span className="chat-webhooks__name">{hook.name}</span>
        <span className={`chat-webhooks__status ${status.toneClass}`}>
          <span className="material-symbols-outlined" aria-hidden="true">
            {status.icon}
          </span>
          <span>{status.label}</span>
        </span>
      </div>

      <WebhookCardMeta hook={hook} testResult={testResult} />

      <WebhookCardActions
        hook={hook}
        isDM={isDM}
        busy={busy}
        onToggle={onToggle}
        onToggleMassMentions={onToggleMassMentions}
        onTest={onTest}
        onConsent={onConsent}
        onRequestConfirm={setConfirmAction}
      />

      {confirmAction && (
        <WebhookConfirmDialog
          kind={confirmAction}
          busy={busy}
          onCancel={() => setConfirmAction(null)}
          onConfirm={() => {
            const action = confirmAction;
            setConfirmAction(null);
            if (action === "rotate") {
              onRotate(hook);
            } else {
              onDelete(hook);
            }
          }}
        />
      )}
    </li>
  );
}

function WebhookListBlock({
  state,
  creating,
  busy,
  testResults,
  onToggle,
  onToggleMassMentions,
  onRotate,
  onDelete,
  onTest,
  onConsent,
}: {
  state: ListWebhooksResult;
  creating: boolean;
  busy: boolean;
  testResults: Record<string, ManualWebhookTestResult>;
  onToggle: (hook: ConversationWebhook) => void;
  onToggleMassMentions: (hook: ConversationWebhook) => void;
  onRotate: (hook: ConversationWebhook) => void;
  onDelete: (hook: ConversationWebhook) => void;
  onTest: (hook: ConversationWebhook) => void;
  onConsent: (hook: ConversationWebhook, approved: boolean) => void;
}) {
  if (!state.canManage) return null;
  if (state.webhooks.length === 0) {
    return creating ? null : (
      <p className="chat-webhooks__meta">Nenhum webhook configurado nesta conversa.</p>
    );
  }
  return (
    <ul className="chat-webhooks__list">
      {state.webhooks.map((hook) => (
        <WebhookCard
          key={hook.id}
          hook={hook}
          isDM={state.isDM}
          busy={busy}
          testResult={testResults[hook.id]}
          onToggle={onToggle}
          onToggleMassMentions={onToggleMassMentions}
          onRotate={onRotate}
          onDelete={onDelete}
          onTest={onTest}
          onConsent={onConsent}
        />
      ))}
    </ul>
  );
}

function canShowWebhooksSection(state: ListWebhooksResult | null): state is ListWebhooksResult {
  if (!state) return false;
  return state.canManage || state.activeCount > 0 || state.pendingConsentCount > 0;
}

export default function ConversationWebhooksSection({ kind, conversationId }: Props) {
  const [state, setState] = useState<ListWebhooksResult | null>(null);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [reveal, setReveal] = useState<WebhookSecretReveal | null>(null);
  const [testResults, setTestResults] = useState<Record<string, ManualWebhookTestResult>>({});

  const reload = useCallback(async () => {
    if (!conversationId) return;
    try {
      const res = await listConversationWebhooks(kind, conversationId);
      setState(res);
    } catch {
      setState(null);
    }
  }, [kind, conversationId]);

  useEffect(() => {
    if (!conversationId) return;
    const controller = new AbortController();
    void listConversationWebhooks(kind, conversationId, controller.signal).then(
      (res) => setState(res),
      (err) => {
        if (err instanceof Error && err.name === "AbortError") return;
        setState(null);
      },
    );
    return () => controller.abort();
  }, [kind, conversationId]);

  if (!canShowWebhooksSection(state)) return null;

  async function runAction(action: () => Promise<void>, fallbackError: string) {
    setBusy(true);
    setError("");
    try {
      await action();
      await reload();
    } catch (err) {
      setError(errorMessage(err, fallbackError));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="chat-details__section"
      aria-label="Webhooks e integrações"
      data-testid="chat-webhooks-section"
    >
      <div className="chat-details__section-head">
        <h3 className="chat-details__label">Webhooks / Integrações</h3>
        {state.canManage && !creating && (
          <button
            type="button"
            className="chat-webhooks__header-btn"
            onClick={() => setCreating(true)}
            data-testid="chat-webhooks-new"
          >
            Novo webhook
          </button>
        )}
      </div>

      <IntegrationIndicator state={state} />
      {reveal && <SecretBanner reveal={reveal} onClose={() => setReveal(null)} />}

      {state.canManage && creating && (
        <WebhookCreateForm
          isDM={state.isDM}
          submitting={busy}
          onCancel={() => setCreating(false)}
          onSubmit={(payload) =>
            runAction(async () => {
              const created = await createConversationWebhook(kind, conversationId, payload);
              setReveal(created);
              setCreating(false);
            }, "Não foi possível criar o webhook.")
          }
        />
      )}

      {error && (
        <p className="chat-webhooks__error" role="alert">
          {error}
        </p>
      )}

      <WebhookListBlock
        state={state}
        creating={creating}
        busy={busy}
        testResults={testResults}
        onToggle={(item) =>
          void runAction(async () => {
            await updateConversationWebhook(kind, conversationId, item.id, {
              enabled: !item.enabled,
            });
          }, "Não foi possível atualizar o webhook.")
        }
        onToggleMassMentions={(item) =>
          void runAction(async () => {
            await updateConversationWebhook(kind, conversationId, item.id, {
              allowMassMentions: !item.allowMassMentions,
            });
          }, "Não foi possível atualizar a permissão de menções em massa.")
        }
        onRotate={(item) =>
          void runAction(async () => {
            const rotated = await rotateConversationWebhookSecret(kind, conversationId, item.id);
            setReveal(rotated);
          }, "Não foi possível rotacionar o segredo.")
        }
        onDelete={(item) =>
          void runAction(async () => {
            await deleteConversationWebhook(kind, conversationId, item.id);
          }, "Não foi possível excluir o webhook.")
        }
        onTest={(item) =>
          void runAction(async () => {
            const res = await testConversationWebhook(kind, conversationId, item.id);
            setTestResults((prev) => ({ ...prev, [item.id]: res }));
          }, "Não foi possível testar o webhook.")
        }
        onConsent={(item, approved) =>
          void runAction(async () => {
            await decideDMWebhookConsent(conversationId, item.id, approved);
          }, "Não foi possível registrar o consentimento.")
        }
      />
    </section>
  );
}
