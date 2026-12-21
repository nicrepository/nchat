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
- `POST .../webhooks`: cria webhook `incoming` ou `outgoing` (para `incoming` em
  canais e grupos, aceita opcionalmente `allow_mass_mentions: boolean`, padrão
  `false`).
- `PATCH .../webhooks/{webhookID}`: atualiza `name`, `avatar_url`, `target_url`,
  `events`, `enabled` ou `allow_mass_mentions` (somente `incoming` em canais e
  grupos).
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

### Payload aceito (`schema_version: "1"`)

```json
{
  "schema_version": "1",
  "text": "Deploy finalizado com sucesso — veja [o log](https://ci.example.com/runs/123)",
  "external_id": "deploy-12345",
  "metadata": {
    "source": "ci"
  },
  "attachments": [
    {
      "type": "card",
      "title": "Pipeline v2.4.0",
      "severity": "success",
      "description": "Artefatos publicados em **produção**.",
      "fields": [
        { "label": "Ambiente", "value": "production" },
        { "label": "Commit", "value": "`a1b2c3d`" }
      ],
      "actions": [
        { "type": "link", "label": "Ver execução", "url": "https://ci.example.com/runs/123" }
      ],
      "footer": "CI/CD Integrado"
    }
  ]
}
```

Regras e limites:

- Corpo máximo: **64 KiB**, `Content-Type: application/json`.
- `schema_version`: opcional; omitido equivale a `"1"`. Valores diferentes de `"1"` retornam HTTP `400`.
- `text`: até **4.000** caracteres. Obrigatório quando `attachments` estiver vazio; quando `attachments` tiver ao menos 1 card e `text` for omitido, o backend gera automaticamente um texto de fallback resumido a partir do primeiro card (garantindo compatibilidade com clientes antigos, busca e prévias).
- `external_id`: opcional, até 128 caracteres.
- `metadata`: opcional, até **10** chaves (chave até 40 caracteres, valor até 200 caracteres).
- `attachments`: opcional, até **5** cards (`type: "card"`):
  - `title` (até **160** caracteres) ou `description` (até **2.000** caracteres): ao menos um é obrigatório.
  - `severity`: `"info"` (padrão), `"success"`, `"warning"` ou `"error"`.
  - `fields`: até **10** itens com `label` (1–64 caracteres) e `value` (1–300 caracteres, com suporte inline a Markdown).
  - `actions`: até **5** botões de link (`type: "link"`), `label` (1–48 caracteres) e `url` apenas `http://` ou `https://` sem credenciais embutidas (até **2.048** bytes). URLs `javascript:`, `data:`, `file:` ou relativas são recusadas com `400`. Ações interativas com callback pertencem à Fase 3 ([RFC e modelo de ameaças](../architecture/webhook-interactive-messages-rfc.md)).
  - `footer`: opcional, até **160** caracteres.
  - **Imagens externas**: propositalmente não suportadas em `card` nesta versão para evitar vazamento de IP de usuários, tracking por pixel, CSP `img-src` externa e vetores de SSRF; suporte futuro deverá passar por proxy autenticado e sanitização dedicada.
- Campos desconhecidos (incluindo tentativas de impersonation como `user_id`, `sender_id`, `username`, `role`, `avatar_url`) são recusados com HTTP `400`.
- Mensagens criadas são gravadas em `body_format: "v2"`, marcadas com `is_integration: true` e `sender_id` igual ao UUID do webhook (nunca um `auth.users.id`), sendo renderizadas com badge `Integração`.
- Mensagens recebidas via incoming webhook atualizam o histórico, WebSocket e marcadores de leitura normalmente; menções validadas pelo servidor geram notificações `kind = 'mention'` em `chat.notification_outbox` (push, som e Central de Notificações). Mensagens sem menções validadas não geram notificações push em massa.

### Menções em Incoming Webhooks (#1341, #1346)

Uma integração pode mencionar participantes no campo `text` usando o formato canônico do NChat ou resolvendo diretamente pelo e-mail corporativo:

- **Usuário por UUID**: `@[Rótulo](mention:user:<uuid-do-usuario>)`
- **Usuário por e-mail (#1346)**: `@[Rótulo](mention:email:<email-do-colaborador>)` ou sem rótulo `@[](mention:email:<email-do-colaborador>)`
- **Todos da conversa (`@all`)**: `@[all](mention:all:00000000-0000-0000-0000-000000000000)`

Regras de validação e segurança aplicadas pelo servidor antes de gravar:

1. **Membro ativo obrigatório**: somente usuários com conta ativa e participação ativa na conversa de destino (`chat.channel_members` no canal ou `chat.dm_members` em DM/grupo) e no workspace são aceitos.
2. **Resolução case-insensitive por e-mail**: tokens `mention:email:` são resolvidos em lote contra `auth.users.email` (`CITEXT`) com no máximo **20** candidatos distintos por tipo por mensagem (`MaxWebhookMentionCandidates`) e reescritos para o token canônico `@[DisplayName](mention:user:<uuid>)`. Nenhum token `mention:email:` é persistido em `body_text`, `mentions_json`, `search_vector` ou WebSocket.
3. **Reescrita autoritativa do rótulo**: o servidor substitui o rótulo enviado pelo `display_name` atual do usuário (ou `all` no caso de `@all`), impedindo spoofing de nome.
4. **Permissão explícita para `@all`**: menções `@all` só são ativadas quando o webhook possui `allow_mass_mentions: true` (desligado por padrão; indisponível em DMs 1:1) e respeitam o teto de **200** destinatários.
5. **Limite por mensagem e deduplicação**: no máximo **10** menções distintas validadas por mensagem, compartilhadas entre UUID, e-mail e `@all`. Menções ao mesmo usuário por e-mail (mesmo em caixas diferentes) e por UUID são deduplicadas para 1 menção e 1 notificação.
6. **Fallback seguro e proteção de PII**: qualquer marcação inválida, malformada, de usuário fora da conversa, inativo, `@all` sem permissão ou excedente ao limite é convertida em texto simples sem gerar notificação e sem alterar o status HTTP (`201 Created`). Para tokens `mention:email:`, quando o rótulo é omitido ou é o próprio endereço de e-mail, o fallback exibe apenas `@parte-local` (nunca o e-mail completo nem o domínio).
7. **Resposta HTTP anti-enumeração**: para impedir que um chamador externo use o endpoint como oráculo de associação (`email -> user_id/display_name/membership`), a resposta HTTP de `POST /api/chat/integrations/webhooks/incoming/{webhookID}` (`201 Created` e replay `200 OK`) omite `body_text` e `webhook_mentions`. Os clientes autenticados (histórico HTTP e WebSocket) continuam recebendo `body_text` reescrito e `webhook_mentions` normalmente.
8. **Notificações e replay idempotente**: o servidor grava as linhas em `chat.notification_outbox` na mesma transação. Replays idempotentes (`external_id` / `Idempotency-Key`) não duplicam notificações.

**Exemplo com menção por UUID:**

```bash
curl -sS -X POST "https://chat.exemplo.interno/api/chat/integrations/webhooks/incoming/${WEBHOOK_ID}" \
  -H "Authorization: Bearer ${NCHAT_WEBHOOK_SECRET}" \
  -H "Content-Type: application/json" \
  -d '{
    "schema_version": "1",
    "external_id": "ticket-4821-assigned",
    "text": "Novo chamado atribuído para @[Ana](mention:user:11111111-1111-4111-8111-111111111111): verificar fila de suporte."
  }'
```

**Exemplo com menção diretamente pelo e-mail:**

```bash
curl -sS -X POST "https://chat.exemplo.interno/api/chat/integrations/webhooks/incoming/${WEBHOOK_ID}" \
  -H "Authorization: Bearer ${NCHAT_WEBHOOK_SECRET}" \
  -H "Content-Type: application/json" \
  -d '{
    "schema_version": "1",
    "external_id": "ticket-4822-assigned",
    "text": "Novo chamado atribuído para @[](mention:email:ana.silva@exemplo.interno): verificar fila de suporte."
  }'
```

### Formatação Markdown suportada e limitações (#1322 Fase 1)

O renderizador compartilhado (`RichTextRenderer`) suporta para mensagens de integração (`body_format: "v2"`) e descrições de cards:

- **Suportado**: **negrito** (`**texto**`), _itálico_ (`*texto*`), **_negrito+itálico_** (`***texto***`), ~~tachado~~ (`~~texto~~`), código inline (`` `código` ``), blocos de código (` ``` `), links Markdown explícitos `[rótulo](https://...)` (somente `http:`/`https:`, abertos com `rel="noopener noreferrer"`), separadores horizontais (`---`, `***`, `___`), cabeçalhos (`#`, `##`, `###`), blockquotes (`> texto`), listas ordenadas, não ordenadas, aninhadas (indentação de 2 espaços), checklists (`- [x] ` / `- [ ] `) e tabelas GFM com pipes (`| col | col |`).
- **Não suportado explicitamente (mantido como texto literal)**: HTML bruto (`<b>`, `<script>`, etc.), imagens Markdown (`![alt](url)`), notas de rodapé, fórmulas LaTeX, highlight de sintaxe por linguagem em blocos de código e atributos/estilos inline arbitrários.

### Exemplos genéricos de uso (CI/CD e Monitoramento)

**CI/CD (notificação de deploy com card rico):**

```bash
curl -sS -X POST "https://chat.exemplo.interno/api/chat/integrations/webhooks/incoming/${WEBHOOK_ID}" \
  -H "Authorization: Bearer ${NCHAT_WEBHOOK_SECRET}" \
  -H "Content-Type: application/json" \
  -d '{
    "schema_version": "1",
    "external_id": "deploy-app-2026-12-14-01",
    "text": "## Deploy em Produção\nStatus: ~~pendente~~ **concluído**",
    "attachments": [
      {
        "type": "card",
        "title": "Release v2.4.0 publicada",
        "severity": "success",
        "description": "Rollback automático configurado — consulte o [runbook](https://docs.exemplo.interno/runbooks/deploy).",
        "fields": [
          { "label": "Serviço", "value": "`api-gateway`" },
          { "label": "Versão", "value": "v2.4.0" }
        ],
        "actions": [
          { "type": "link", "label": "Abrir pipeline", "url": "https://ci.exemplo.interno/pipelines/42" }
        ],
        "footer": "CI/CD"
      }
    ]
  }'
```

**Monitoramento / Alertas (card sem `text`, usando fallback automático):**

```bash
curl -sS -X POST "https://chat.exemplo.interno/api/chat/integrations/webhooks/incoming/${WEBHOOK_ID}" \
  -H "X-NChat-Webhook-Secret: ${NCHAT_WEBHOOK_SECRET}" \
  -H "Content-Type: application/json" \
  -d '{
    "schema_version": "1",
    "external_id": "alert-high-latency-901",
    "attachments": [
      {
        "type": "card",
        "title": "Latência p95 acima do SLO",
        "severity": "error",
        "description": "Serviço `chat-service` registrou **620ms** nos últimos 5 minutos.",
        "fields": [
          { "label": "Cluster", "value": "prod-sa-east-1" },
          { "label": "Severidade", "value": "Crítica" }
        ],
        "actions": [
          { "type": "link", "label": "Ver métricas", "url": "https://metrics.exemplo.interno/d/slo" }
        ],
        "footer": "Alertmanager"
      }
    ]
  }'
```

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
