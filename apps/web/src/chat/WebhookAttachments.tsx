/**
 * Renders structured rich cards attached to incoming webhook messages (#1322).
 *
 * Security invariants:
 * - No HTML injection: text stays React children, Markdown uses RichTextRenderer.
 * - External action links are re-validated via sanitizeMarkdownHref (`http`/`https`).
 * - No external images are loaded directly by the browser.
 */

import type {
  WebhookAttachment,
  WebhookAttachmentAction,
  WebhookAttachmentField,
  WebhookCardSeverity,
} from "./chatTypes";
import { sanitizeMarkdownHref } from "./markdownSafety";
import RichTextRenderer from "./RichTextRenderer";
import "./WebhookAttachments.css";

interface SeverityMeta {
  icon: string;
  label: string;
}

const SEVERITY_META: Record<WebhookCardSeverity, SeverityMeta> = {
  info: { icon: "info", label: "Informação" },
  success: { icon: "check_circle", label: "Sucesso" },
  warning: { icon: "warning", label: "Aviso" },
  error: { icon: "error", label: "Erro" },
};

function CardFields({ fields }: { fields?: WebhookAttachmentField[] }) {
  if (!fields?.length) return null;
  return (
    <dl className="webhook-card__fields">
      {fields.map((field, index) => (
        <div key={index} className="webhook-card__field">
          <dt className="webhook-card__field-label">{field.label}</dt>
          <dd className="webhook-card__field-value">
            <RichTextRenderer text={field.value} bodyFormat="v2" allowMarkdownLinks />
          </dd>
        </div>
      ))}
    </dl>
  );
}

function CardActions({ actions }: { actions?: WebhookAttachmentAction[] }) {
  if (!actions?.length) return null;
  const safeActions = actions
    .map((action) => ({ action, href: sanitizeMarkdownHref(action.url) }))
    .filter(
      (item): item is { action: WebhookAttachmentAction; href: string } => item.href !== null,
    );
  if (safeActions.length === 0) return null;

  return (
    <div className="webhook-card__actions">
      {safeActions.map(({ action, href }, index) => (
        <a
          key={index}
          className="webhook-card__action"
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          title={href}
        >
          <span>{action.label}</span>
          <span className="material-symbols-outlined webhook-card__action-icon" aria-hidden="true">
            open_in_new
          </span>
        </a>
      ))}
    </div>
  );
}

function WebhookCard({ card }: { card: WebhookAttachment }) {
  const meta = SEVERITY_META[card.severity] ?? SEVERITY_META.info;
  return (
    <article
      className={`webhook-card webhook-card--${card.severity}`}
      data-testid="webhook-card"
      data-severity={card.severity}
      aria-label={card.title ? `${meta.label}: ${card.title}` : meta.label}
    >
      <div className="webhook-card__header">
        <span className="webhook-card__severity" data-testid="webhook-card-severity">
          <span
            className="material-symbols-outlined webhook-card__severity-icon"
            aria-hidden="true"
          >
            {meta.icon}
          </span>
          <span>{meta.label}</span>
        </span>
        {card.title && <h4 className="webhook-card__title">{card.title}</h4>}
      </div>

      {card.description && (
        <div className="webhook-card__description">
          <RichTextRenderer text={card.description} bodyFormat="v2" allowMarkdownLinks />
        </div>
      )}

      <CardFields fields={card.fields} />
      <CardActions actions={card.actions} />

      {card.footer && <footer className="webhook-card__footer">{card.footer}</footer>}
    </article>
  );
}

export interface WebhookAttachmentsProps {
  attachments?: WebhookAttachment[];
}

export default function WebhookAttachments({ attachments }: WebhookAttachmentsProps) {
  if (!attachments?.length) return null;
  return (
    <div className="webhook-cards" data-testid="webhook-cards">
      {attachments.map((card, index) => (
        <WebhookCard key={index} card={card} />
      ))}
    </div>
  );
}
