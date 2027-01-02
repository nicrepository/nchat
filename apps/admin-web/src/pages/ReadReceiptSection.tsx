import { useCallback, useState } from "react";

import {
  listReadReceiptPolicies,
  updateReadReceiptPolicy,
  type ReadReceiptPolicy,
} from "../api/managementApi";
import { AdminApiError } from "../api/client";
import Pagination from "../components/Pagination";
import QueryStates from "../components/QueryStates";
import { classify, useAdminQuery } from "../lib/useAdminQuery";

const PAGE_SIZE = 25;

const MODE_LABELS: Record<string, string> = {
  disabled: "Desativados",
  direct: "Apenas DMs diretas",
  direct_and_groups: "DMs diretas e grupos",
  direct_groups_and_channels: "DMs diretas, grupos e canais",
};

/** The names switch only reaches conversations with more than one reader. */
const namesApply = (mode: string) => mode !== "disabled" && mode !== "direct";

/**
 * Read receipts: where they exist in each workspace (issue #1226).
 *
 * It configures who may be observed and shows no receipt: no administrative
 * route returns one. It has its own request, so a failure here leaves the
 * anti-spam forms above it working, and the other way around.
 */
export default function ReadReceiptSection({ editable }: { editable: boolean }) {
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const cursor = cursors[cursors.length - 1];
  const load = useCallback(
    (signal: AbortSignal) => listReadReceiptPolicies(cursor, PAGE_SIZE, signal),
    [cursor],
  );
  const query = useAdminQuery(load);
  const page = query.data;

  return (
    <section aria-labelledby="admin-receipts-title">
      <h2 id="admin-receipts-title">Confirmações de leitura</h2>
      <p className="admin-lead">
        Define em quais conversas pode existir confirmação individual de leitura. Esta versão ainda
        não registra nem mostra confirmações: a escolha fica guardada e só terá efeito quando o
        recurso for ativado, com aviso prévio às pessoas. Depois disso, ampliar o alcance exige um
        aviso publicado há pelo menos 7 dias; reduzir ou desativar é sempre possível.
      </p>
      <ul className="admin-fixed-list">
        <li>
          <strong>DMs diretas identificam quem leu</strong> — só há uma outra pessoa na conversa.
        </li>
        <li>
          <strong>Em grupos pequenos, o total pode revelar quem leu</strong>, mesmo sem a lista
          nominal.
        </li>
        <li>
          <strong>Reduzir ou desativar não apaga o que já foi registrado</strong>, e reativar não
          preenche o intervalo.
        </li>
      </ul>

      <QueryStates
        status={query.status}
        message={query.message}
        empty="Nenhum workspace encontrado."
        isEmpty={page !== null && page.items.length === 0}
        onRetry={query.reload}
      />

      {query.status === "ready" && page !== null && page.items.length > 0 && (
        <>
          <ul className="admin-policy-list">
            {page.items.map((policy) => (
              <ReadReceiptForm
                key={policy.workspace.id}
                policy={policy}
                modes={page.modes}
                editable={editable}
              />
            ))}
          </ul>
          <Pagination
            count={page.items.length}
            hasMore={page.hasMore}
            canGoBack={cursors.length > 1}
            busy={false}
            onNext={() => setCursors((stack) => [...stack, page.nextCursor])}
            onPrevious={() => setCursors((stack) => stack.slice(0, -1))}
          />
        </>
      )}
    </section>
  );
}

interface ReadReceiptFormProps {
  policy: ReadReceiptPolicy;
  modes: string[];
  editable: boolean;
}

const refusal = (error: unknown) =>
  error instanceof AdminApiError && error.code === "read_receipt_notice_required"
    ? "Não foi salvo: falta um aviso às pessoas, publicado e registrado há pelo menos 7 dias, que cubra este alcance."
    : classify(error).message;

/** One workspace's policy. Like AntiSpamForm, it adopts what the server stored. */
function ReadReceiptForm({ policy, modes, editable }: ReadReceiptFormProps) {
  const [mode, setMode] = useState(policy.mode);
  const [readerNames, setReaderNames] = useState(policy.readerNames);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const id = `read-receipts-${policy.workspace.id}`;

  const submit = () => {
    if (saving) return;
    setSaving(true);
    setFeedback(null);
    updateReadReceiptPolicy(policy.workspace.id, mode, readerNames)
      .then((saved) => {
        setMode(saved.mode);
        setReaderNames(saved.readerNames);
        setFeedback({
          tone: "ok",
          text: `Política salva: ${MODE_LABELS[saved.mode] ?? saved.mode}.`,
        });
      })
      .catch((error: unknown) => setFeedback({ tone: "error", text: refusal(error) }))
      .finally(() => setSaving(false));
  };

  return (
    <li className="admin-policy">
      <form
        aria-label={`Confirmações de leitura de ${policy.workspace.name}`}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <h3>{policy.workspace.name}</h3>
        <p className="admin-table__muted">
          <code>{policy.workspace.slug}</code> · {policy.workspace.status}
        </p>

        <label className="admin-field" htmlFor={id}>
          <span>Onde há confirmação de leitura</span>
        </label>
        <div className="admin-field__row">
          <select
            id={id}
            value={mode}
            disabled={!editable || saving}
            onChange={(event) => setMode(event.target.value)}
          >
            {modes.map((option) => (
              <option key={option} value={option}>
                {MODE_LABELS[option] ?? option}
              </option>
            ))}
          </select>
          {editable && (
            <button type="submit" className="admin-button">
              {saving ? "Salvando…" : "Salvar política"}
            </button>
          )}
        </div>

        <label>
          <input
            type="checkbox"
            checked={readerNames}
            disabled={!editable || saving}
            aria-describedby={`${id}-names`}
            onChange={(event) => setReaderNames(event.target.checked)}
          />{" "}
          Permitir a lista de quem leu em grupos e canais
        </label>
        <p id={`${id}-names`} className="admin-field__help">
          {namesApply(mode)
            ? "Vale só para os grupos e canais que a opção acima permite."
            : "Sem efeito com a opção acima: ela não inclui grupos nem canais."}
        </p>

        {feedback !== null && (
          <p
            className={feedback.tone === "ok" ? "admin-notice" : "admin-alert"}
            role={feedback.tone === "ok" ? "status" : "alert"}
            data-testid="admin-receipts-feedback"
          >
            {feedback.text}
          </p>
        )}
        {!editable && (
          <p className="admin-notice">
            Você só pode consultar: falta a permissão <code>admin.security.manage</code>.
          </p>
        )}
      </form>
    </li>
  );
}
