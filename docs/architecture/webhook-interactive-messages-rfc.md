# RFC e Modelo de Ameaças: Ações Interativas em Webhooks (Issue #1322 — Fase 3)

Status: **Em revisão pré-implementação** (obrigatório revisar contrato e modelo de ameaças antes de implementar código de callbacks).

---

## 1. Objetivo e Escopo

Permitir que cards ricos publicados por um _incoming webhook_ declarem botões/ações interativas executáveis por participantes autorizados diretamente na timeline (ex.: aprovar deploy, reconhecer incidente), despachando um callback autenticado do `chat-service` para um endpoint HTTPS previamente cadastrado no webhook e refletindo estado de execução e auditoria na mensagem.

Fora de escopo neste documento:

- Execução automática no cliente (browsers nunca fazem requisições diretas a URLs externas de callback).
- Submissão de formulários/modais complexos em uma primeira iteração (deixar como extensão futura `schema_version: "2"`).

---

## 2. Contrato Proposto (Fase 3)

### 2.1 Extensão de `attachments[].actions[]`

```json
{
  "type": "callback",
  "action_id": "approve_deploy",
  "label": "Aprovar produção",
  "style": "primary",
  "confirm": {
    "title": "Confirmar deploy em produção?",
    "description": "Esta ação aplicará a release v2.4.0.",
    "confirm_label": "Confirmar"
  },
  "expires_at": "2026-12-15T18:00:00Z",
  "value": "release-2026-12-14-01"
}
```

Regras de contrato:

- URL de destino **não é aceita por mensagem**; callbacks só podem apontar para uma `callback_url` configurada administrativamente no próprio `conversation_webhooks` (respeitando aprovação/consentimento DM).
- `action_id`: identificador alfanumérico (`^[a-zA-Z0-9._-]{1,64}$`), único por card.
- `style`: `"default" | "primary" | "danger"`.
- `confirm`: opcional no schema, obrigatório para `style: "danger"` ou flag `sensitive: true`.
- `expires_at`: opcional; teto máximo servidor de **7 dias** após `created_at`.

### 2.2 Endpoint autenticado de disparo no `chat-service`

`POST /api/chat/messages/{messageID}/webhook-actions/{actionID}`

- Exige sessão JWT autenticada + verificação de pertencimento ativo ao workspace e à conversa (`channel_members` ou `dm_participants`) + política de roles configurável (padrão: membros com permissão de escrita na conversa; opção futura de restringir a moderadores/admins).
- Header `Idempotency-Key` (obrigatório ou UUID derivado por clique) e janela curta de bloqueio por mensagem/ação para evitar duplo disparo simultâneo.

### 2.3 Callback assinado enviado pelo servidor (Server → Integração)

- Transporte: mesmo cliente HTTP endurecido de outgoing webhooks (`webhook_http_client.go`), reutilizando:
  - Somente `https://` na porta `443`, sem proxy, sem redirects (`http.ErrUseLastResponse`).
  - Dialer com resolução DNS única + bloqueio integral de IPs privados/reservados/link-local/loopback (anti-SSRF e anti-DNS-rebinding).
  - Timeout rígido de resposta síncrona (ex.: **5s** total) com limite máximo de leitura de corpo (**16 KiB**).
- Headers de assinatura e anti-replay:
  - `X-NChat-Signature-256: sha256=<HMAC-SHA256(signing_secret, timestamp + "." + rawBody)>`
  - `X-NChat-Timestamp`: timestamp Unix (janela de tolerância 300s)
  - `X-NChat-Event: webhook.action`
  - `X-NChat-Delivery-ID`: UUID da execução idempotente

Payload do callback:

```json
{
  "version": "1",
  "type": "webhook.action",
  "delivery_id": "uuid",
  "occurred_at": "2026-12-14T19:00:00Z",
  "workspace_id": "uuid",
  "conversation": { "id": "uuid", "type": "channel" },
  "webhook_id": "uuid",
  "message_id": "uuid",
  "action": { "id": "approve_deploy", "value": "release-2026-12-14-01" },
  "actor": { "id": "uuid", "display_name": "Ana Silva" }
}
```

### 2.4 Estados na Mensagem e Auditoria

Nova tabela sugerida: `chat.webhook_action_executions` + projeção de estado por ação (`idle` → `pending` → `completed` / `failed` / `expired`), propagada via evento WebSocket (`message.action_updated`) para convergência entre sessões.

Resposta estruturada opcional da integração (`2xx`, JSON estrito, máx. 4 KiB):

- `status_text` (texto curto sanitizado sem HTML, até 160 chars)
- `disable_action: true | false`
- `updated_card` (opcional, validado pelas mesmas regras da Fase 2).

Toda execução registra entrada em `chat.webhook_audit_logs` (`actor_id`, `webhook_id`, `message_id`, `action_id`, status HTTP e latência — nunca segredos).

---

## 3. Modelo de Ameaças (STRIDE)

| Categoria                  | Ameaça identificada                                                                                                                                     | Mitigação obrigatória antes da implementação                                                                                                                                                                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Spoofing**               | Callback forjado por terceiro fingindo ser o `chat-service`; ou usuário enviando `actor_id` falso                                                       | Assinar payload bruto com `HMAC-SHA256` (`signing_key_envelope` AES-256-GCM já existente) + timestamp anti-replay (`<= 300s`). `actor` vem exclusivamente do JWT validado no servidor.                                                                        |
| **Tampering**              | Alteração da URL de callback dentro do JSON da mensagem por payload malicioso ou XSS no rótulo                                                          | Ações de mensagem nunca definem URLs arbitrárias; callback vai somente para a `callback_url` administrada no cadastro do webhook. Todos os textos permanecem nós React escapados.                                                                             |
| **Repudiation**            | Usuário nega ter aprovado ação crítica (ex.: deploy/rollback) via botão no chat                                                                         | Persistência atômica em `chat.webhook_action_executions` + `chat.webhook_audit_logs` com `actor_id`, `action_id`, `message_id`, `delivery_id` e timestamp antes/depois do dispatch.                                                                           |
| **Information Disclosure** | SSRF para metadata cloud (`169.254.169.254`) ou rede interna; vazamento de resposta bruta da integração para clientes; vazamento de e-mails no callback | Reuso integral do `DialSafeHTTPS` (bloqueio CIDR + single DNS lookup + sem redirect). Resposta da integração passa por allowlist de schema estrito. `actor` envia apenas `id` e `display_name` (nunca `email` ou tokens).                                     |
| **Denial of Service**      | Cliques repetidos/flood amplificando requisições contra serviços externos ou exaurindo workers do `chat-service`                                        | Lock/idempotência por `(message_id, action_id, idempotency_key)`, rate limit por usuário + webhook + workspace, timeout curto (5s), circuit-breaker/auto-disable compartilhado com outgoing webhooks, sem retry automático para cliques síncronos do usuário. |
| **Elevation of Privilege** | Usuário fora da conversa ou DM sem consentimento aciona callback privilegiado; webhook em DM ativa ação sem consentimento do outro participante         | Verificação estrita de membro ativo na conversa alvo; em DMs, exigir `consent_status = 'approved'` antes de aceitar disparo; suporte a diálogo de confirmação explícito para ações `danger`/sensíveis; expiração server-side (`expires_at`).                  |

---

## 4. Quebra sugerida em issues filhas após aprovação desta RFC

1. **Issue filha A (Backend Contrato & Persistência)**: schema `callback_url` em webhooks, tabela `chat.webhook_action_executions`, validação de ações `callback` e estados `pending/completed/failed/expired`.
2. **Issue filha B (Backend Dispatch & Segurança)**: endpoint `POST .../webhook-actions/{actionID}`, assinatura HMAC, reutilização do `webhook_http_client` anti-SSRF, auditoria, rate limit e atualização realtime via WS.
3. **Issue filha C (Frontend UX Interativa)**: botões de ação no `WebhookAttachments`, modal de confirmação para ações sensíveis, estados de carregamento/erro/sucesso/expiração e testes E2E.
