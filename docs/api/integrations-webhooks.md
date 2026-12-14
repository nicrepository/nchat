# Webhooks de Entrada e Saída por Conversa (Issue #499)

Documentação do contrato, segurança e operação dos webhooks escopados por conversa
(canais públicos, canais privados, grupos e DMs) implementados no `chat-service`.

---

## 1. Visão geral e permissões

Cada webhook pertence a exatamente um workspace e a exatamente uma conversa
(um canal ou uma conversa DM/grupo).

Quem pode administrar webhooks:

- **Canais públicos e privados**: `owner`/`admin` do workspace, criador do canal,
  moderador do canal ou `owner`/`admin` da conversa.
- **Grupos**: `owner`/`admin` do workspace, criador do grupo ou `owner`/`admin`
  da conversa.
- **Mensagens diretas (DMs 1:1)**: qualquer um dos dois participantes pode criar
  ou remover integrações, porém **nenhuma entrega de entrada ou saída ocorre
  sem consentimento explícito da outra pessoa participante**.
  - O criador não pode autoaprovar.
  - Alterar `target_url` ou a lista de `events` em uma DM aprovada retorna o
    consentimento para `pending` até nova aprovação.
  - A outra pessoa pode pausar (`enabled: false`), revogar ou excluir a
    integração a qualquer momento.

Participantes comuns sem permissão administrativa visualizam apenas o indicador
discreto de integração ativa no painel de detalhes da conversa (com aviso explícito
em DMs).

Limite por conversa: **10 webhooks**.

---

## 2. Gestão administrativa (API autenticada)

Todas as rotas exigem sessão autenticada (`Authorization: Bearer <jwt>`) e
retornam `Cache-Control: no-store`. O segredo em texto claro é retornado **uma
única vez** na criação e na rotação; listagens exibem apenas `credential_hint`.

- Canais: `/api/chat/channels/{channelID}/webhooks`
- Grupos e DMs: `/api/chat/dm/{conversationID}/webhooks`

Operações:

- `GET .../webhooks`: lista indicador (`active_count`, `pending_consent_count`) e
  webhooks (apenas quando `can_manage` é verdadeiro).
- `POST .../webhooks`: cria webhook `incoming` ou `outgoing`.
- `PATCH .../webhooks/{webhookID}`: atualiza `name`, `avatar_url`, `target_url`,
  `events` ou `enabled`.
- `POST .../webhooks/{webhookID}/rotate-secret`: gera novo segredo e invalida o
  anterior imediatamente.
- `POST .../webhooks/{webhookID}/test`: envia evento manual `webhook.test` para
  webhooks `outgoing` e retorna status HTTP, latência e categoria sanitizada de erro.
- `POST /api/chat/dm/{conversationID}/webhooks/{webhookID}/consent`: aprova ou
  revoga consentimento em DM (`{"approved": true|false}`).
- `DELETE .../webhooks/{webhookID}`: exclui a integração imediatamente.

Todas as mutações administrativas e desabilitações automáticas gravam trilha em
`chat.webhook_audit_logs` sem armazenar segredos ou payloads completos.

---

## 3. Incoming Webhooks (Entrada)

### Endpoint

`POST /api/chat/integrations/webhooks/incoming/{webhookID}`

### Autenticação

Enviar o segredo obtido na criação/rotação em um dos headers:

- `Authorization: Bearer nchat_whk_...`
- `X-NChat-Webhook-Secret: nchat_whk_...`

No banco é armazenado somente o hash SHA-256 (`credential_hash`), comparado em
tempo constante.

### Payload aceito

```json
{
  "text": "Deploy finalizado com sucesso",
  "external_id": "deploy-12345",
  "metadata": {
    "source": "ci"
  }
}
```

Regras e limites:

- Corpo máximo: **64 KiB**, `Content-Type: application/json`.
- `text`: obrigatório, 1 a **4.000** caracteres.
- `external_id`: opcional, até 128 caracteres.
- `metadata`: opcional, até **10** chaves (chave até 40 caracteres, valor até
  200 caracteres).
- Campos desconhecidos (incluindo tentativas de impersonation como `user_id`,
  `sender_id`, `username`, `role`, `avatar_url`) são recusados com HTTP `400`.
- Mensagens criadas são marcadas com `is_integration: true` e `sender_id` igual
  ao UUID do webhook (nunca um `auth.users.id`), sendo renderizadas com badge
  `Integração`.
- Nesta primeira versão, mensagens recebidas via incoming webhook atualizam o
  histórico, WebSocket e marcadores de leitura normalmente, mas não geram
  enfileiramento de push notifications (`chat.notification_outbox`).

### Idempotência

Informe `external_id` no payload ou o header `Idempotency-Key` (se ambos forem
enviados com valores diferentes, a requisição retorna `400`). Entregas repetidas
com a mesma chave para o mesmo webhook retornam HTTP `200` com header
`Idempotency-Replayed: true` e a mensagem original sem duplicar broadcast.

### Rate limits (Incoming)

- Por IP de origem: **120 req/min**
- Por webhook: **60 req/min**
- Por workspace (após validação do segredo): **300 req/min**

Exceder qualquer limite retorna HTTP `429` com `Retry-After: 60`.

---

## 4. Outgoing Webhooks (Saída)

### Configuração necessária no servidor

A variável `WEBHOOK_SECRET_ENCRYPTION_KEY` deve conter uma chave de **32 bytes
codificada em Base64** para cifrar os segredos de assinatura em repouso
(AES-256-GCM com AAD vinculado ao `webhook_id`). Quando ausente, a criação e a
rotação de outgoing webhooks falham de forma segura (`503`).

### Catálogo de eventos (`version: "1"`)

- `message.created`
- `message.updated`
- `message.deleted`
- `reaction.added`
- `reaction.removed`
- `member.added`
- `member.removed`
- `conversation.updated`
- `webhook.test` (somente envio manual pelo botão de teste)

### Envelope enviado

```json
{
  "id": "evt_0193...",
  "type": "message.created",
  "version": "1",
  "occurred_at": "2026-10-01T12:00:00Z",
  "workspace_id": "...",
  "conversation": {
    "id": "...",
    "type": "channel"
  },
  "data": {
    "message_id": "...",
    "sender_id": "...",
    "text": "..."
  }
}
```

Privacidade: e-mails, tokens e listas completas de membros nunca são incluídos
no envelope.

### Validação de assinatura HMAC-SHA256 e anti-replay

Headers enviados em toda entrega:

- `X-NChat-Signature-256`: `sha256=<hex>`
- `X-NChat-Timestamp`: timestamp Unix em segundos
- `X-NChat-Event`: tipo do evento
- `X-NChat-Event-ID`: identificador único estável entre retries para deduplicação

A assinatura é calculada sobre a string `<timestamp>.<corpo_bruto_utf8>` usando
HMAC-SHA256 com o segredo do webhook. O consumidor deve:

1. Validar que `abs(now - timestamp) <= 300` segundos (janela recomendada de 5 minutos).
2. Recomputar `HMAC-SHA256(secret, timestamp + "." + rawBody)` e comparar em
   tempo constante com `X-NChat-Signature-256`.
3. Deduplicar por `X-NChat-Event-ID`.

Exemplo em Node.js:

```js
import crypto from "node:crypto";

export function verifyWebhook(secret, rawBody, headers) {
  const ts = headers["x-nchat-timestamp"];
  const sig = headers["x-nchat-signature-256"] ?? "";
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(ts)) > 300) return false;
  const expected =
    "sha256=" + crypto.createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(sig);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
```

### Entrega assíncrona, retries e auto-desabilitação

- Eventos são gravados em `chat.webhook_outbox_events` e entregues pelo
  `WebhookWorker` sem bloquear transações do chat.
- Timeout por tentativa: **8s** (dial/TLS: 3s, headers: 5s).
- Retries (`408`, `429`, `5xx`, timeout e falha de conexão): backoff exponencial
  a partir de **30s** (até 1h) com jitter de ±20%, máximo de **5 tentativas**.
- Erros permanentes (`3xx`, `4xx` exceto `408`/`429`) e esgotamento de tentativas
  vão para `dead_letter`.
- Após **20 falhas consecutivas**, o webhook é marcado `auto_disabled`,
  desativado (`enabled = false`) e auditado (`auto_disabled`).

### Proteção contra SSRF, DNS rebinding e loops

- Somente `https://` na porta padrão `443`, sem credenciais embutidas.
- O dialer resolve DNS uma única vez por tentativa, bloqueia todos os endereços
  privados/reservados (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`,
  `192.168.0.0/16`, `169.254.0.0/16`, `100.64.0.0/10`, `::1`, `fe80::/10`,
  `fc00::/7`, mapeados IPv4-in-IPv6 etc.) e conecta diretamente ao IP validado
  sem proxy (`Proxy: nil`), eliminando DNS rebinding.
- Redirects não são seguidos (`http.ErrUseLastResponse`).
- Anti-loop: eventos associados a mensagens originadas por incoming webhooks
  (`chat.message_webhook_origins`) não são enfileirados para outgoing webhooks.
