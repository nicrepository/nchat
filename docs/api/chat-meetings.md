# Meeting lifecycle API — issue #1053

## Contrato HTTP

| Método | Rota                                    | Resultado                        |
| ------ | --------------------------------------- | -------------------------------- |
| POST   | `/api/chat/meetings`                    | `201` nova criação; `200` replay |
| PATCH  | `/api/chat/meetings/{meetingID}`        | `200` detalhes persistidos       |
| POST   | `/api/chat/meetings/{meetingID}/cancel` | `200` cancelamento ou no-op      |
| GET    | `/api/chat/meetings/{meetingID}`        | `200` estado atual (#1056/#1057) |

Todas exigem Bearer JWT válido, sessão ativa e `Content-Type: application/json`.
O workspace é resolvido no servidor por `GetDefaultWorkspace`, como nas rotas de
canais e DMs. Não há workspace selecionável no path, query ou body. A autorização
transacional ainda exige membership elegível nesse workspace; o resolver não
concede acesso. O ID da reunião não concede acesso.

O envelope é o compartilhado: `{"data": {...}}` ou
`{"error": {"code": "...", "message": "..."}}`.

### Create

Exige exatamente um `Idempotency-Key` com 1–128 caracteres ASCII de
`[A-Za-z0-9._:-]`. Chave ausente, vazia, repetida ou fora desse formato recebe
`400`. A chave não é uma credencial.

```json
{
  "title": "Planejamento",
  "description": "Pauta da reunião",
  "starts_at": "2026-11-03T10:00:00-03:00",
  "ends_at": "2026-11-03T11:00:00-03:00",
  "timezone": "America/Sao_Paulo",
  "join_policy": "invited_only",
  "conversation": {
    "kind": "channel",
    "id": "33333333-3333-4333-8333-333333333333"
  },
  "participants": [
    {
      "user_id": "22222222-2222-4222-8222-222222222222",
      "role": "cohost"
    }
  ]
}
```

`description`, `join_policy`, `conversation` e `participants` são opcionais.
Join policy omitida ou vazia assume `invited_only`, conforme o domínio.
Conversation aceita `channel` e `dm`. `conversation_members` exige uma conversa.
O organizer é o actor autenticado, incluído uma única vez como `organizer` com
RSVP `accepted`. Participantes recebem RSVP `pending`; role omitida assume
`attendee`. Somente `attendee` e `cohost` podem ser atribuídos. Duplicatas,
organizer repetido e UUID zero de participante recebem `400`.

Todos os convidados devem ter conta ativa, membership ativa no mesmo workspace
e acesso à conversa quando associada. Unknown user, conta suspensa ou removida,
outro workspace e falta de acesso à conversa produzem o mesmo `400 invalid meeting`,
sem identificar o alvo. Uma falha desfaz reunião, organizer, convidados e claim.

O domínio normaliza título, descrição e timezone por trim; valida título com
1–120 code points e descrição com até 5000, controles, intervalo estritamente
positivo e timezone IANA. Não há teto de duração. Horários são RFC 3339 com offset
explícito ou `Z`; strings civis sem offset são recusadas. Instantes persistem em
UTC com precisão de microssegundos; timezone civil permanece independente.

Replay retorna a identidade **da reunião original** e sua representação atual,
como na criação de canais: uma reunião editada ou cancelada retorna seus dados
atuais e ETag atual. Não se restaura um snapshot anterior. A resposta inclui
`Idempotency-Replayed: true` apenas no replay e `Location` com a identidade do
recurso. A #1053 não implementava GET; a #1056 acrescentou o GET dessa
localização (ver abaixo). Não há listagem.

A mesma chave com intenção diferente recebe `409 idempotency_key_reused`.
O replay revalida acesso na transação e pode retornar `404` após revogação.
Ele não reinsere participantes nem altera versão ou timestamps.

### Update

Exige exatamente um ETag forte em `If-Match`, por exemplo `If-Match: "1"`.
A sintaxe é uma versão decimal positiva entre aspas, sem zeros iniciais, no
intervalo de `int64`. Wildcard, weak ETag, lista de ETags e cabeçalho repetido
são recusados. Ausência recebe `428`; malformação recebe `400`.

```json
{ "title": "Novo planejamento", "description": "" }
```

PATCH aceita somente `title`, `description`, `starts_at`, `ends_at`, `timezone`
e `join_policy`. Campo omitido preserva seu valor; string vazia é um valor
fornecido (sujeito à validação do domínio); `description: ""` limpa a descrição.
`null`, corpo `null` e patch vazio são recusados. Conversation e roster são
imutáveis nessa operação. Cohost edita detalhes, mas somente organizer pode
alterar join policy, por `AuthorizeMeetingUpdate`.

O service encaminha o PATCH sem ler a reunião ou o roster. O storage obtém a
reunião com `FOR UPDATE`, verifica acesso e capability básica de update e compara
a versão esperada. Só então mescla os campos presentes sobre os detalhes dessa
linha bloqueada, valida a join policy resultante com `AuthorizeMeetingUpdate`,
aplica `Meeting.Update` e escreve com `WHERE version = $expected`, tudo na mesma
transação. Actor invisível recebe `404`; actor visível sem capability recebe
`403`; actor autorizado com versão antiga recebe `412 stale_version` antes da
validação da alteração de join policy. A leitura, a mesclagem e o CAS usam a
mesma versão persistida.
Dois updates com a mesma versão permitem uma única escrita. Estado terminal
não permite edição. Retry após um commit pode receber `412`; update não possui
ledger de idempotência.

### Cancel

Exige `If-Match` no mesmo formato e corpo JSON vazio `{}`.
Somente organizer autorizado cancela, pela capability de domínio. A transição
permitida é `scheduled → cancelled`. Reunião em andamento ou encerrada não pode
ser cancelada (`409`). Não há hard delete ou remoção de roster.

Uma transição real exige a versão corrente. Se já estiver `cancelled`, o domínio
retorna no-op inclusive com a versão antiga enviada na primeira tentativa.
A autorização é reavaliada antes desse no-op. Versão e `updated_at` permanecem
iguais após o primeiro cancelamento.

### Respostas e erros

Sucessos incluem `id`, `workspace_id`, `organizer_user_id`, `conversation`
(objeto ou null), `title`, `description`, `starts_at`, `ends_at`, `timezone`,
`join_policy`, `status`, `version`, `created_at` e `updated_at`.
Não incluem `room_key`, hash, chave de idempotência ou colunas internas.
`ETag: "N"` representa a versão da linha Meeting; roster/RSVP não são incluídos
nessa representação. `Cache-Control: no-store` protege respostas privadas.

| HTTP | Código                   | Condição                                                   |
| ---- | ------------------------ | ---------------------------------------------------------- |
| 400  | `bad_request`            | JSON, campo desconhecido, UUID, chave ou dados inválidos   |
| 401  | `unauthorized`           | autenticação/sessão inválida ou ausente                    |
| 403  | `forbidden`              | recurso visível, capability ausente; create não autorizado |
| 404  | `not_found`              | recurso inexistente, de outro workspace ou invisível       |
| 409  | `idempotency_key_reused` | chave de create com intenção diferente                     |
| 409  | `conflict`               | conflito de estado do domínio                              |
| 412  | `stale_version`          | versão obsoleta para uma escrita real                      |
| 415  | `bad_request`            | Content-Type diferente de application/json                 |
| 428  | `precondition_required`  | If-Match ausente no update/cancel                          |
| 429  | `rate_limited`           | orçamento excedido; Retry-After: 60                        |
| 500  | `internal_error`         | falha interna, sem mensagem SQL                            |
| 503  | `service_unavailable`    | dependência necessária indisponível                        |

O limite compartilhado existente aplica 10 creates/minuto e 20 updates/minuto,
20 cancels/minuto por usuário, com contadores distintos por operação e iguais
em todas as réplicas. Falha do limiter recusa a operação. O body tem o teto
operacional já usado no chat, **64 KiB**. Não foi criada cota de participantes:
o teto de parsing também limita a quantidade de identidades recebidas.

## Persistência e decisões

| Decisão                                             | Razão                                                                      | Alternativa descartada                                      |
| --------------------------------------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Rotas sem workspace no path                         | Convenção real de canais/DMs, workspace server-side                        | Nova convenção de workspace selecionável                    |
| Claim dedicada PostgreSQL                           | Reinício, réplicas e timeout dependem de autoridade durável                | Mutex/cache local e novo requisito Valkey para idempotência |
| PK `(workspace_id, actor_user_id, idempotency_key)` | Namespace da operação é a tabela de create Meeting                         | Chave global compartilhada entre usuários                   |
| `INSERT ON CONFLICT DO NOTHING RETURNING`           | Unique constraint arbitra requests simultâneas                             | SELECT seguido de INSERT e UPDATE artificial                |
| FK de meeting diferida                              | Claim antecede recurso; commit exige ambos                                 | Claim órfã ou commit separado                               |
| SHA-256 de intenção normalizada                     | Defaults, UUIDs, UTC/microssegundos e participantes ordenados são estáveis | Hash do JSON bruto                                          |
| If-Match e versão existente                         | CAS e estado já são autoridades da #1052                                   | Timestamp como controle de concorrência                     |
| Fatos de todos os convidados em lote                | Preserva ordem de locks entre tabelas e UUIDs                              | AddMeetingParticipant em transações posteriores             |
| Replay do recurso atual                             | Mesmo padrão de canais, representação coerente com estado commitado        | Snapshot HTTP duplicado no ledger                           |

A claim, reunião e roster compartilham uma transação. Claims não têm expiração
nem limpeza automática nesta issue: timeout de resposta é recuperável enquanto
recurso e claim existirem. A FK faz cascade somente quando a reunião é removida
pelos fluxos preexistentes; cancelar nunca remove nada.

Fingerprint usa JSON de uma **struct tipada**, não do payload HTTP: marcador
`meeting-create/v1`, MeetingDetails normalizados, conversation canônica e
convidados com UUID canônico/role default ordenados por user ID. A ordem dos
participantes não tem significado. IDs gerados, timestamps de execução, chave,
actor e workspace não entram no hash; os dois últimos compõem a namespace.

Lock order preservada: claim (somente create), Meeting (quando já existe),
workspace, conversation, workspace memberships por UUID, accounts por UUID,
conversation memberships por UUID. No create a identidade ainda não é visível;
após proteger os fatos, a transação insere sua própria reunião. Não há consulta
de rede, retry de deadlock ou chamada a outro serviço dentro da transação.

Reutiliza `NewMeeting`, `Meeting.Update`, `Meeting.Transition`,
`AuthorizeMeeting`, `AuthorizeMeetingUpdate`, `AuthorizeMeetingParticipantChange`,
`MeetingInviteeEligible` e `PGXMeetingStore`. A #1054 restringe novos convites a usuários internos não guest; veja
[Participantes de reuniões](chat-meeting-participants.md).

## Threat model e observabilidade

Metadados, roster, vínculos privados e versões atravessam client → auth middleware
→ handler → service → domínio/storage → PostgreSQL. Cada fronteira tem controles:

- Client → API: autenticação, parsing estrito, body limitado, rate limit e DTO
  por allowlist impedem mass assignment e consumo sem orçamento.
- Workspace/conversation → meeting: fatos protegidos na transação, FKs compostas
  existentes e erros uniformes impedem BOLA, cross-workspace e enumeração privada.
- Actor → alvo interno: elegibilidade de todos é decidida sob lock; a falha não
  identifica qual usuário existe ou perdeu acesso.
- Chave/versão → escrita: namespace, hash, unique constraint, FK, CAS e transição
  de domínio impedem replay com outra intenção, duplicação e lost update.

A instrumentação HTTP compartilhada mede método, rota parametrizada e status:
create novo/replay são 201/200, conflito de chave é 409, stale é 412 e falhas
transacionais são 500. Não se adicionam logs de body, título, descrição, chave,
convite, token ou SQL; nem IDs privados em labels. Não há infraestrutura nova
de dashboards/eventos/outbox.

Testes PostgreSQL dessa família pertencem ao gate **Tests / Go Coverage**, junto
à #1052, explicitamente nomeados em `link-safety-postgres-coverage.sh`.
Playwright é não aplicável: não há UI ou consumidor web dessas novas rotas.

A seleção contextual, roster paginado e gestão de participantes estão em
[Participantes de reuniões — #1054](chat-meeting-participants.md).

## Leitura e convergência realtime — #1056

### GET `/api/chat/meetings/{meetingID}`

Devolve a mesma representação de create/update/cancel, com `ETag: "N"` e
`Cache-Control: no-store`, sem corpo nem `Content-Type` exigidos. Autoriza com
`meeting:view` em transação de leitura (`FOR SHARE` na linha da reunião), sem o
roster, que continua na rota paginada da #1054. Inexistente, de outro workspace,
invisível ou de participante removido de reunião `invited_only` respondem o
mesmo `404`. Orçamento de 120 leituras/minuto por usuário (`429`,
`Retry-After: 60`).

### Evento `meeting.updated`

```json
{
  "schema_version": 1,
  "type": "meeting.updated",
  "workspace_id": "…",
  "target_type": "channel",
  "target_id": "…",
  "meeting_id": "…",
  "event_id": "…",
  "source_instance_id": "…",
  "created_at": "…"
}
```

Somente rota e `meeting_id`: nenhum título, horário, status, versão, roster ou
actor. É publicado **após o commit** de create (não em replay), update, cancel
(inclusive no-op), adicionar/alterar/remover participante e invite-all com
`added > 0`. Vai para os assinantes da conversa da reunião pela rota comum: fila
local, cópia best-effort no Valkey, reautorização por assinante no fan-out e gap
da #947 quando a reautorização falha operacionalmente. Reunião sem conversa não
tem rota realtime; seus leitores convergem pelos demais sinais abaixo.

O cliente (`apps/web/src/meetings/meetingRealtime.ts`, hook `useMeeting`) relê a
reunião pelo GET em: `meeting.updated`; `subscribed` ou
`conversation.sync_required` da conversa; reabertura do socket compartilhado
(reconexão ou troca de identidade); página visível de novo; passe de 5 minutos
enquanto visível. Uma leitura por reunião em voo; sinais durante ela agendam
exatamente mais uma. Versão nunca regride; mesma versão é aplicada (roster não
altera `version`). `404/403` → `unavailable`; falha transitória mantém o último
estado com backoff (até 5 tentativas; `429` espera 60 s; `401` fica com a
sessão). Troca de identidade descarta tudo o que a anterior leu. Não há socket
novo: o store entra no socket compartilhado e declara as conversas como mais um
dono de assinatura.

### Compatibilidade Blue/Green (#948)

| Superfície        | N → N+1                               | N+1 → N                                                               |
| ----------------- | ------------------------------------- | --------------------------------------------------------------------- |
| Valkey/bus        | N não publica o tipo                  | N descarta o tipo desconhecido; por isso o writer nasce desligado     |
| WebSocket         | cliente N ignora tipo desconhecido    | cliente N+1 converge pelos sinais de reconexão/visibilidade/periódico |
| HTTP              | GET novo; rotas antigas inalteradas   | sem GET em N: o store fica em `error` e tenta de novo pelos sinais    |
| PostgreSQL/config | sem migration; flag ausente = `false` | idem                                                                  |

`CHAT_MEETING_REALTIME_ENABLED` (default `false`) controla apenas o writer; o
reader existe em toda build. Abertura em produção: `make prod-meeting-realtime`
após o slot anterior não ter pods (runbook, seção 16d). Valor inválido impede o
start, como os demais gates.

### Threat model

| Ameaça                                | Controle                                                                                          |
| ------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Vazamento de metadados pelo broadcast | Evento sem estado; o GET reautoriza por leitor; `invited_only` continua `404` para não convidados |
| BOLA/IDOR no GET                      | Workspace e actor da sessão; `meeting:view` no domínio; erros uniformes                           |
| Evento forjado/malformado no bus      | Canonicalização: UUIDs, rota `channel`/`dm`, sem `message_id`/recipient, blocos alheios removidos |
| Mirar refetch em usuário arbitrário   | Entrega só por assinatura já autorizada e reautorizada no fan-out                                 |
| Tempestade de refetch                 | Coalescência por reunião, backoff limitado, orçamento 120/min                                     |
| Dados de outra identidade             | Leitura descartada se a geração de sessão mudou; views zeradas na troca                           |
| Logs                                  | Sem IDs de reunião, workspace ou alvo nas linhas de falha de publish/rota                         |

### Testes

- Go: hub (conversa certa, leitor não autorizado, duas réplicas, duplicado,
  falha de autorização remota, canonicalização, falha de bus, cancelamento),
  serviço (publica só após sucesso, não em replay/erro, rota de roster, contexto
  desacoplado), HTTP (GET, 404/403, ID inválido, 401, 429), config e adapter.
- PostgreSQL: `TestMeetingViewConvergesToTheCommittedStatePostgreSQL` e
  `TestMeetingRealtimeRoutePostgreSQL` (visões não autorizadas, participante
  removido, cancelamento, rota por workspace).
- Vitest: store com o `chatSocket` real e WebSocket falso (edição/cancelamento
  sem F5, duplicado/fora de ordem, reconexão, removido, versão, retries, 429/401,
  visibilidade/passe periódico, troca de identidade, socket único), validação
  do GET e hook.
- Playwright: não aplicável nesta issue. Nenhuma superfície renderiza reuniões
  ainda; o card (#1057) e os detalhes (#1058) consomem `useMeeting` e trazem as
  jornadas E2E.

## Card na timeline — #1057

### Âncora

Uma reunião criada com conversa ganha, na transação da criação, uma mensagem de
sistema na própria conversa:

```json
{
  "kind": "system",
  "sender_id": "<organizer>",
  "event_type": "meeting_scheduled",
  "event_payload": { "meeting_id": "<uuid>" }
}
```

O payload não carrega título, horário, status nem participantes: o card lê tudo
isso pelo `GET` autorizado, então a linha nunca diverge da reunião. Replay,
edição, mudanças de roster e cancelamento não gravam outra âncora, então existe
um único card por reunião, e um cancelamento continua no histórico como o mesmo
card. Uma criação que falha não deixa âncora. Reunião sem conversa não tem card.
A âncora chega aos outros leitores pelo `conversation.event` que toda mensagem
de sistema já usa, e eles a leem pela listagem autorizada de mensagens.

### Leitura

O `GET` passa a incluir `participant_count`, o tamanho do roster lido sob o
mesmo `FOR SHARE` da reunião. Só a leitura o carrega; as respostas de
create/update/cancel mantêm o formato. O ETag continua sendo a versão da reunião.
Uma mudança de roster já publica `meeting.updated` (#1056), e o cliente aplica a
mesma versão, então a contagem converge.

### Cliente

`MeetingTimelineCard` renderiza a âncora com `useMeeting`:

| Estado da leitura | O card mostra                                                          |
| ----------------- | ---------------------------------------------------------------------- |
| `loading`         | quem agendou e "Carregando reunião…" (`aria-busy`)                     |
| `ready`           | título, status, horários em `<time>`, fuso, participantes, ações       |
| `unavailable`     | quem agendou e "Esta reunião não está disponível para você." Nada mais |
| `error`           | o último estado confirmado com aviso, ou aviso de falha sem dados      |

Fase temporal, só de apresentação: `cancelled`, `ended` e `in_progress` seguem o
status do servidor; uma reunião `scheduled` é "Agendada", "Começa em N min" nos
15 minutos anteriores, "Em andamento" entre início e fim e "Encerrada" depois do
fim. O card nunca escreve nem pressupõe transição. A fase tem texto e ícone
próprios, a cor só reforça. Não há polling: cada card montado mantém um único
timer até a próxima fronteira (início da contagem, cada minuto dela, início,
fim), e nenhum quando o tempo não muda mais nada.

Os horários aparecem no fuso do leitor. Se o fuso da reunião for outro, o card
mostra também os horários no fuso da reunião.

Ações: "Detalhes" quando a reunião é legível e "Entrar" só entre o início da
contagem e o fim, e nunca em reunião cancelada ou encerrada. O card decide quando
oferecer cada ação; o que ela faz vem de `MeetingCardActionsContext`, fornecido
pela tela de detalhes (#1058) e pelo ingresso autorizado (#1060). Ação que
ninguém fornece não é renderizada: com a #1058 o card mostra "Detalhes"; "Entrar"
espera a #1060.

Virtualização: só cards montados leem a reunião. O store guarda a última visão
confirmada de até 200 reuniões soltas, da sessão atual, então um card que sai da
janela virtual e volta aparece de imediato e revalida, sem voltar a "carregando".

### Visibilidade do ID

A âncora entrega o `meeting_id` a todo leitor da conversa, como o
`meeting.updated` da #1056. Isso é intencional: agendar na conversa é publicar a
reunião ali. Em `workspace_members_with_link`, o ID funciona como link, então
quem lê a conversa pode abrir a reunião, coerente com a política escolhida pelo
organizer. Em `invited_only`, o leitor não convidado vê só quem agendou e que a
reunião não está disponível para ele; o `GET` responde `404`.

### Compatibilidade Blue/Green (#948)

| Superfície | N → N+1                                    | N+1 → N                                                        |
| ---------- | ------------------------------------------ | -------------------------------------------------------------- |
| PostgreSQL | N não grava a âncora                       | N limpa o tipo desconhecido; o cliente mostra linha genérica   |
| WebSocket  | `conversation.event` já existe em N        | idem                                                           |
| HTTP       | `participant_count` é campo novo e omitido | cliente N+1 aceita leitura sem o campo e não mostra a contagem |
| Web        | cliente N mostra "Evento da conversa"      | —                                                              |

`CHAT_MEETING_TIMELINE_CARDS_ENABLED` (default `false`) controla só o writer.
Abertura em produção: `make prod-meeting-timeline-cards` depois que o slot
anterior não tiver pods (runbook, seção 16e). Não há backfill para reuniões
criadas com o gate fechado.

### Threat model

| Ameaça                                  | Controle                                                                                       |
| --------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Forjar uma âncora                       | Nenhuma rota aceita `kind`, `event_type` ou payload; só a transação de criação grava a âncora  |
| Card divergente da reunião              | Payload só com o ID; conteúdo vem do `GET` reautorizado                                        |
| Vazamento a não convidados              | `GET` com `meeting:view`; `unavailable` não mostra título, horário nem contagem                |
| ID malformado mirando outra rota        | O cliente só aceita UUID na âncora; o resto vira linha genérica                                |
| XSS por título                          | Texto React; nenhum HTML vindo do servidor                                                     |
| Custo de N cards                        | Só cards montados leem; leitura compartilhada por reunião; memória limitada; orçamento 120/min |
| Estado de outra identidade após remount | Memória marcada com a geração da sessão e limpa na troca                                       |

### Testes

- Go: domínio (tipo e payload), serviço (âncora só com gate, publicação após
  commit com contexto desacoplado, nada em replay ou sem âncora), HTTP
  (`participant_count`), config e adapter.
- PostgreSQL: `TestMeetingTimelineAnchorIsUniquePostgreSQL` (gate fechado sem
  âncora, leitura autorizada da âncora, replay/edição/cancelamento sem duplicar)
  e `TestMeetingTimelineAnchorFollowsTheConversationPostgreSQL` (grupo, sem
  conversa, rollback), além da contagem em
  `TestMeetingViewConvergesToTheCommittedStatePostgreSQL`.
- Vitest: modelo temporal (fronteiras da contagem, próxima mudança, fusos, ano),
  card (estados, edição no mesmo card, cancelamento, contagem regressiva sem
  polling, ações por fase, fuso do leitor), store (memória no remount, sessão,
  limite), mapeamento da âncora, texto do evento e virtualização (só cards
  montados leem).
- Playwright (`e2e/messaging/meeting-card.spec.ts`): edição e cancelamento sem
  F5, reload, leitor sem acesso, recuperação de falha, contagem regressiva com
  relógio controlado, 360 px sem overflow e leitor em outro fuso.

## Detalhes da reunião — #1058

### Leitura

O `GET` passa a incluir, além de `participant_count`:

```json
{
  "rsvp_summary": { "accepted": 1, "tentative": 0, "declined": 1, "pending": 2 },
  "organizer_name": "Ana Souza",
  "capabilities": ["meeting:update", "meeting:change_join_policy", "meeting:cancel"]
}
```

- `rsvp_summary` conta o roster por resposta, na mesma consulta e sob o mesmo
  `FOR SHARE` da contagem.
- `organizer_name` é vazio quando a conta do organizer foi excluída.
- `capabilities` é o que este leitor pode fazer agora, decidido por
  `domain.MeetingViewerCapabilities` com `AuthorizeMeeting` e
  `AuthorizeMeetingUpdate` e com as regras de estado de `Update` e `Transition`:
  nada de editar uma reunião encerrada ou cancelada, nem cancelar uma em
  andamento. `meeting:change_join_policy` só é informado ao leitor (só o
  organizer muda a política). É uma dica para a interface: toda escrita decide
  de novo sob os próprios locks. Lista vazia quando não há ação; nunca `null`.

O roster (`GET …/participants`) passa a trazer `display_name`
([participantes](chat-meeting-participants.md)).

### Cliente

`MeetingDetailsProvider` fornece o "Detalhes" do card e mantém a reunião aberta
na URL, como `?meeting=<id>` na rota da própria conversa. "Copiar link" copia
esse endereço. Refresh mantém os detalhes abertos, e sair da conversa os fecha.
Abrir e fechar substituem a entrada do histórico, então Voltar continua saindo
da conversa. Parâmetro que não é UUID não abre nada.

`MeetingDetailsDialog` mostra a leitura autorizada (`useMeeting`), então
edições e cancelamentos feitos em qualquer lugar convergem nele sem F5. Em
desktop é um modal; abaixo de 768 px, uma folha ancorada na borda inferior.
Escape volta uma camada: a confirmação de cancelamento, depois a edição, depois
o diálogo. Ao fechar, o foco volta para quem abriu ou, se o card saiu da janela
virtual e voltou, para o "Detalhes" do card.

| Ação                    | Aparece quando                                              |
| ----------------------- | ----------------------------------------------------------- |
| Editar                  | `meeting:update`                                            |
| Cancelar reunião        | `meeting:cancel`                                            |
| Entrar                  | janela de entrada do leitor (#1060) e uma sessão de chamada |
| Copiar link             | a reunião tem conversa                                      |
| Adicionar ao calendário | quando a #1061 existir                                      |
| RSVP                    | `meeting:rsvp` (#1059)                                      |
| Status de sincronização | quando o M2 existir                                         |

Editar reaproveita os campos do agendamento. O `PATCH` leva `If-Match` com a
versão em que a edição começou e só os campos alterados. Assim, salvar sobre uma
versão mais nova preserva o que outra pessoa mudou nos outros campos. Um envio
por vez: duplo clique e Enter repetido geram uma requisição. Sem alteração, não
há requisição. Recusa mantém o formulário. `412` vira conflito: o formulário é
mantido, a leitura é refeita, e a pessoa escolhe entre "Salvar mesmo assim",
habilitado só depois que a versão atual foi lida, e "Descartar minhas
alterações". A política de entrada aparece bloqueada para quem não tem
`meeting:change_join_policy`.

Cancelar pede confirmação explícita (`alertdialog`), que avisa que a reunião
continua no histórico como cancelada. Depois de um `412`, só pede de novo depois
que a versão atual foi lida. `409` explica que a reunião já foi encerrada ou
cancelada.

### Compatibilidade Blue/Green (#948)

| Superfície | N → N+1                                                     | N+1 → N |
| ---------- | ----------------------------------------------------------- | ------- |
| HTTP       | campos novos são aditivos; cliente N os ignora              | —       |
| Web        | cliente N+1 lendo servidor N: sem `capabilities`, sem ações | —       |

Sem migration e sem flag: a leitura só acrescenta campos, e o cliente não
oferece ação que o servidor não concedeu.

### Threat model

| Ameaça                                   | Controle                                                                                 |
| ---------------------------------------- | ---------------------------------------------------------------------------------------- |
| Ação oferecida a quem não pode           | `capabilities` vem do servidor; a escrita reautoriza sob lock                            |
| Edição sobre versão que o leitor não viu | `If-Match` obrigatório; `412` nunca é reenviado sem nova leitura e escolha explícita     |
| Cancelamento acidental ou duplicado      | Confirmação explícita; um envio por vez; cancelamento repetido é idempotente no servidor |
| Nomes de participantes a quem não vê     | Roster exige `meeting:view`; nomes são os mesmos já visíveis aos membros do workspace    |
| Link malformado mirando outra rota       | Só UUID abre detalhes; o ID vai para `encodeURIComponent` e para um seletor já validado  |
| XSS por título, descrição ou nome        | Texto React; descrição com `white-space: pre-wrap`, sem HTML                             |
| Replay após troca de identidade          | Mutações usam o transporte sem replay após refresh de token (mesmo de create)            |

### Testes

- Go: `TestMeetingViewerCapabilities*` (papel, estado, política de entrada),
  HTTP (`rsvp_summary`, `organizer_name`, `capabilities` vazio como `[]`).
- PostgreSQL: `TestMeetingViewTellsWhatTheDetailsShowPostgreSQL` e
  `TestMeetingRosterNamesItsParticipantsPostgreSQL`.
- Vitest: modelo (rascunho a partir da reunião, inclusive hora repetida no DST;
  patch mínimo; textos; link; erros), API (`If-Match`, corpo, validação dos
  campos novos, roster), diálogo (capabilities, edição, envio duplo, validação,
  conflito, recusa, cancelamento, Escape em camadas, foco), provider (URL, link
  inválido, foco de volta ao card) e store (`refreshMeeting`).
- Playwright (`e2e/messaging/meeting-details.spec.ts`): edição com `If-Match` e
  o card acompanhando, conflito aplicando só o campo do leitor, cancelamento
  explícito que fica no histórico, link e refresh, leitor só de leitura, link
  inválido e folha inferior em 375 px com teclado.

## RSVP interno — #1059

### `PUT /api/chat/meetings/{meetingID}/rsvp`

```json
{ "rsvp": "accepted" }
```

Registra a resposta de quem chama. A sessão define de quem é a resposta, e o
corpo não aceita outro campo. As respostas são `accepted`, `tentative` e
`declined`. `pending` é só o estado inicial de um convite, e ninguém responde
"pendente". Sucesso: `200` com a linha do participante (`user_id`, `role`,
`rsvp`, `invited_at`, `updated_at`).

- **Idempotente.** `PUT` porque repetir a mesma resposta não escreve nada:
  `updated_at` continua sendo o instante da última mudança real, e nada é
  anunciado. Não há `If-Match`: só a própria pessoa escreve a sua resposta, então
  a última que ela enviou é a dela. Respostas concorrentes da mesma pessoa
  (duas abas) se serializam na linha do participante.
- **Autorização.** `meeting:rsvp`: cohost ou attendee de uma reunião aberta. O
  organizer é sempre `accepted` e recebe `403`. Quem vê a reunião pela política
  de entrada, mas não está no roster, também recebe `403`. Quem não a vê recebe
  `404`, e reunião encerrada ou cancelada responde `409`. Não muda a `version`
  da reunião.
- **Rate limit.** O mesmo orçamento das demais escritas de roster, por usuário.

O `GET` passa a incluir `viewer_rsvp`, a resposta de quem lê (ausente fora do
roster), além de `rsvp_summary`, que já existia.

### Realtime

Uma resposta que mudou publica `meeting.updated` (#1056) pela conversa da
reunião depois do commit. Os outros leitores releem pelo `GET` autorizado e
convergem para a mesma resposta e o mesmo resumo. Hints duplicados ou fora de
ordem custam no máximo uma leitura a mais, e uma resposta repetida não publica
nada. Assim, um cliente que repete o pedido não faz todos os outros relerem.

### Cliente

`MeetingRSVPControl` mostra "Você vai participar? [Vou] [Talvez] [Não vou]" no
card e nos detalhes, só com `meeting:rsvp`. A resposta escolhida é um toggle
(`aria-pressed`) com marca de seleção, então não depende de cor. O controle
mostra o `viewer_rsvp` da leitura. Entre uma resposta confirmada e a leitura que
a reflete, mostra a resposta recém-dada, só até a leitura mudar; uma resposta
dada depois em outra aba nunca fica escondida. Um envio por vez. Durante o envio
o botão continua focável (`aria-disabled`), e repetir a resposta atual não envia
nada. Recusa mostra o motivo e volta à resposta registrada. O resumo usa o
vocabulário da issue: "4 confirmados · 1 pendente".

### Sync externo futuro

Os quatro estados correspondem um a um aos de qualquer calendário:

| NChat       | iCalendar `PARTSTAT` | Google `responseStatus` | Microsoft Graph       |
| ----------- | -------------------- | ----------------------- | --------------------- |
| `pending`   | `NEEDS-ACTION`       | `needsAction`           | `none`                |
| `accepted`  | `ACCEPTED`           | `accepted`              | `accepted`            |
| `tentative` | `TENTATIVE`          | `tentative`             | `tentativelyAccepted` |
| `declined`  | `DECLINED`           | `declined`              | `declined`            |

A resposta é um valor por participante, sem acoplamento a provider, e
`updated_at` só muda quando a resposta muda, o que serve de base para resolver
conflitos de sync bidirecional. Um worker de sync futuro escreverá pelo mesmo
`SetMeetingRSVP`. Nada aqui depende de Google ou Microsoft.

### Compatibilidade Blue/Green (#948)

Sem migration e sem flag: rota nova e campo novo (`viewer_rsvp`, omitido fora do
roster). Um cliente novo lendo um servidor antigo recebe a reunião sem
`meeting:rsvp` em `capabilities` e não pergunta nada. Uma resposta enviada a um
pod antigo durante a troca recebe `404`/`405` da rota inexistente e mostra o
erro, sem efeito colateral.

### Threat model

| Ameaça                              | Controle                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------------ |
| Responder por outra pessoa          | Sem `user_id` no corpo (campo desconhecido é `400`); o actor vem da sessão     |
| Não participante responder          | `meeting:rsvp` sob a trava de autoridade (`FOR SHARE`) da escrita              |
| Organizer mudar o próprio estado    | Capability nega; o estado fica fixo em `accepted`                              |
| Contagem duplicada ou inconsistente | Uma linha por participante (PK); o resumo é um `count` sob o mesmo `FOR SHARE` |
| Amplificação de hints por repetição | Resposta repetida não publica; rate limit por usuário                          |
| Replay após troca de identidade     | Transporte sem replay após refresh de token                                    |
| Exposição das respostas             | Resumo e roster só com `meeting:view`; `viewer_rsvp` é só a do próprio leitor  |

### Testes

- Go: domínio (`Answer`, `MeetingViewerRSVP`), serviço (anuncia só mudança,
  recusa `pending`, falha não anuncia) e HTTP (resposta do caller, corpo
  estrito, erros, `viewer_rsvp`).
- PostgreSQL: `TestMeetingRSVPIsIdempotentPostgreSQL` (repetição sem escrita,
  accepted→declined, resumo, versão inalterada, `viewer_rsvp` de cada um) e
  `TestMeetingRSVPConcurrentAnswersPostgreSQL` (24 respostas concorrentes de duas
  pessoas, cada participante contado uma vez), além de
  `TestMeetingRSVPPostgreSQL` (não autorizado, organizer, reunião cancelada).
- Vitest: API (corpo, sem replay, validação), controle (capability, um envio
  por vez, foco, resposta repetida, convergência com outra aba, recusa) e card.
- Playwright (`e2e/messaging/meeting-rsvp.spec.ts`): responder pelo card com
  resumo atualizado, repetição sem segundo envio, dois clientes convergindo por
  hint (inclusive duplicado), teclado nos detalhes e recusa.

## Chamada da reunião — #1060

### Responsabilidade

```text
meeting_id → autoriza a entrada → resolve ou cria a chamada → token LiveKit curto
```

A reunião é um alvo de chamada de recurso (`target_type: "meeting"`), com o
mesmo ciclo de canal e grupo (#546, #622): leases cercados por
`participation_id`, uma chamada ativa por alvo e expiração quando nenhum lease
está vivo. Agendar não cria chamada nem sala. A primeira admissão dentro da
janela cria a linha em `chat.calls` e as seguintes entram nela. A sala LiveKit
nasce quando o primeiro token conecta, e a chamada termina quando o último sai.
Nenhuma sala fica ativa por dias.

O `room_key` (`meeting:<id>`) continua estável e não autoriza nada: a sala real
é a da chamada, derivada do UUID dela no media-service. A URL estável é
`/meet/<meeting-id>`. Ela lê a reunião pelo `GET` autorizado e leva aos detalhes
na conversa dela (`/chat/<kind>/<conversa>?meeting=<id>`, #1058). Não concede
nem revela nada além do que a leitura permite: reunião invisível e id malformado
têm a mesma resposta. Nenhum token aparece em URL: ele é pedido ao media-service
por `call_id`, depois da admissão.

### Janela de entrada

| Quem                  | Abre         | Fecha           |
| --------------------- | ------------ | --------------- |
| organizer e cohost    | 60 min antes | 30 min após fim |
| quem mais pode entrar | 15 min antes | 30 min após fim |

A regra é do domínio (`MeetingJoinWindow`, `AuthorizeMeetingCallAdmission`) e
usa o relógio do PostgreSQL na transação da admissão. A janela só decide
admissões: permanecer na chamada não depende dela, e uma reunião que se estende
não derruba ninguém. O `GET` da reunião informa a janela de cada leitor em
`join_opens_at`/`join_closes_at` (ausentes para quem não pode entrar, ou com o
gate fechado). O card e os detalhes mostram "Entrar" só dentro dela, e o único
timer do card acorda também nas bordas da janela.

### Autorização

| Momento                                  | Decide                                                          |
| ---------------------------------------- | --------------------------------------------------------------- |
| `call.start` / `call.join`               | `AuthorizeMeeting(join)` + janela, com a reunião `FOR SHARE`    |
| renovação do lease / `call.leave` / sync | `AuthorizeMeeting(join)` (ver a reunião aberta)                 |
| token no media-service                   | chamada ativa, lease vivo e reunião nem cancelada nem encerrada |

Quem não vê a reunião (fora do roster numa `invited_only`, de outro workspace,
sem conta) recebe o mesmo `call_not_found` de um canal inacessível, e o sync
responde `found=false`. Para quem vê, a janela fechada é `call_not_open` e a
reunião encerrada é `call_invalid_state`. Cancelamento e remoção do roster
encerram a permanência na próxima renovação, e o token não é mais emitido.

### Web

"Entrar" (card e detalhes) chama `joinResourceParticipation({ kind: "meeting" })`
da sessão de chamadas, a mesma porta das chamadas de canal. A janela flutuante, a
aba dedicada e o handoff vêm junto. `call_not_open` vira "A reunião ainda não
está aberta para entrar.", e as demais recusas mantêm a mensagem genérica.

A aba dedicada (`/call/<call_id>`) reconhece a chamada pela `target_type` que o
`call.sync` autenticado devolve. Para `meeting`, ela lê o título pelo `GET` da
reunião (o mesmo que autoriza a leitura; se falhar, o cabeçalho diz "Reunião") e
reentra na sala com `call.join` como qualquer chamada de recurso, que o servidor
admite pelas regras da reunião. Sem isso a aba tomava a posse da mídia e não
reconectava a sala, deixando a pessoa sozinha nela. Os nomes dos participantes
vêm do token do LiveKit; reunião não tem endpoint de perfis de chamada.

### Compatibilidade Blue/Green (#948)

Migration `000075_meeting_calls`, só de expansão: o `calls_target_check` passa a
aceitar `meeting` (superconjunto, com o marcador contract-phase justificado) e
um índice parcial garante uma chamada ativa por reunião, sem tocar no índice de
canal e grupo. Rollback exige o gate fechado e nenhuma chamada de reunião ativa;
a down remove as chamadas de reunião.

`CHAT_MEETING_CALLS_ENABLED` (default `false`) abre a admissão e a janela no
`GET`. Um chat-service anterior não renova leases de reunião e um media-service
anterior não emite o token, então o gate abre só sem slot anterior:
`make prod-meeting-calls` (runbook, seção 16f).

### Threat model

| Ameaça                                 | Controle                                                                                       |
| -------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Entrar sem convite (BOLA/IDOR por id)  | `AuthorizeMeeting(join)` no servidor, na transação da admissão; o id não concede nada          |
| Isolamento de workspace                | Reunião lida com `workspace_id` da sessão; token exige a reunião no workspace da chamada       |
| Vazar metadados a quem não pode        | Recusa idêntica a "não existe"; sync com `found=false`; sem broadcast nem mensagem na conversa |
| Reabrir reunião cancelada ou encerrada | Domínio recusa a admissão; media-service recusa o token mesmo com lease                        |
| Entrar fora da janela                  | Janela no domínio com o relógio do banco; a UI só reflete o que o servidor informou            |
| Token vazado ou reaproveitado          | Token curto, por `call_id` e `participation_id`; lease stale não serve; nunca em URL           |
| Revogação tardia                       | Renovação reautoriza; lease expira dentro de um intervalo; token não é reemitido               |
| Sala pesada ativa por dias             | Chamada nasce na primeira admissão e termina com o último lease                                |
| Encerrar a chamada de todos            | `call.end` recusado para chamada de reunião                                                    |

Limitação: quem já está conectado ao LiveKit continua até o próximo
reconnect ou até a renovação falhar no cliente. O media-service não expulsa
participantes ativos, como acontece hoje com canais.

### Testes

- Go: domínio (janela por papel, bordas exatas, visibilidade antes da janela,
  status), serviço (gate fechado e aberto, janela no `GET`), protocolo (alvo
  `meeting`, sem broadcast, `call_not_open`), HTTP (`join_opens_at`/
  `join_closes_at`) e config.
- PostgreSQL: `TestMeetingCall*`, que cobre primeira admissão e chamada
  compartilhada, recusa a quem não vê e de outro workspace, janela, reuniões
  encerradas, revogação na renovação, fim com o último participante e
  expiração, e admissões simultâneas. Também
  `TestMeetingViewTellsEachReaderTheirJoinWindowPostgreSQL` e, no media-service,
  os casos de token de reunião.
- Vitest: modelo da janela e timer, validação dos campos, `MeetingCallActions`,
  mensagem `call_not_open`, card e detalhes.
- Playwright (`e2e/messaging/meeting-call.spec.ts`): "Entrar" aparece na borda
  da janela e envia `call.start` com `target_type: "meeting"`, sem nada na URL;
  detalhes; recusas; `/meet/<id>` abrindo a reunião na conversa; leitor sem
  janela. Sem LiveKit no ambiente E2E, a jornada
  para na admissão, como nas suítes de chamada existentes.
