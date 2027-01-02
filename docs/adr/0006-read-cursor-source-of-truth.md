# ADR-0006 — Fonte de verdade do estado de leitura e ordem confiável para read receipts

## Status

Proposed — entrega da issue #1215 (auditoria 687-01 do épico #687), revisada
após duas rodadas do Code Quality Review (CQ-01 a CQ-07). Ainda depende de
revalidação independente. Este ADR **não** decide o que exige decisão de
produto ou o que pertence às subissues: essas decisões estão registradas como
**D-1 a D-9** (§14) e apontam para a subissue responsável.

**Atualização da #1217 (21/12/2026).** As decisões H1–H4 do Design Review da
#1217 foram aprovadas e registradas nas issues #1217, #1221 e #1224. Este ADR
passa a refletir essas atribuições: a #1217 entrega só o cursor por
`message_seq` em modo sombra (§6.2.1), D-7 está decidida, e o predicado
definitivo de unread, D-8 e a inversão das caracterizações passam à #1221
(§14). O código do cursor é citado por função ou CTE, não por linha.

**Atualização parcial da #1218.** A SEC-02 foi corrigida: o decoder lê o corpo,
limitado a 64 KiB, sem depender de `Content-Length`, inclusive `chunked`. A
correção vale só para pods #1218+: a convivência com pods anteriores e o rollback
a reabrem (runbook de produção, seção 16g). Em 23/12/2026 a responsabilidade por
D-1 passou à #1364 e a por D-8 à #1221 (§14.3.3). Isso atribui quem decide: as
duas **decisões** continuam pendentes, e o §14.3 continua sendo proposta não
aprovada. A #1218 é uma entrega parcial e segue aberta. São quatro coisas
diferentes:

| Conceito                                   | Estado após a entrega parcial da #1218                                                                                                                                            |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exposição na resposta HTTP                 | **Existe.** `POST …/read` devolve ao próprio leitor `read_seq` (string decimal de BIGINT) e `read_seq_advanced_at` (RFC 3339 UTC), anuláveis. A sidebar e os eventos não os levam |
| Consumo operacional por clientes           | **Nenhum neste repositório.** O web não lê os campos. A API não permite provar a ausência de outros consumidores                                                                  |
| Ativação da sequência                      | Passo do operador (#1216), independente do deploy desta API. Sem ela, ou sem backfill da mensagem, os campos ficam nulos                                                          |
| Dependência do cursor para unread/receipts | **Nenhuma.** O unread e `read_through` seguem as reivindicações legadas até a #1221 (D-8). Receipts dependem de D-1, D-2 e D-5                                                    |

**Integração com a #1316 (24/12/2026).** `POST …/unread` ("marcar como não
lida") é a única operação que pode recuar o cursor **legado** (`cursor_*` e
`last_read_at`). Ela grava a posição sem compará-la com a anterior e incrementa
`unread_epoch` (migration 000081). Onde este ADR diz que o cursor nunca recua,
leia-se: uma **leitura** nunca o recua. Há três ordens, e uma regra não serve para
a outra:

| Estado                                         | Pode recuar?                | Como comparar dois valores                                                                                            |
| ---------------------------------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `read_seq` (cumulativo) e seu instante         | Não. `/unread` não os toca  | O maior vence: `max()` é correto                                                                                      |
| Cursor legado (`read_through`, `unread_count`) | Sim, a cada `POST …/unread` | Por `(unread_epoch, posição)`. `max()` só de posições desfaria o "não lida"                                           |
| `unread_epoch`                                 | Não. Cada `/unread` soma 1  | A maior vence, mesmo com posição anterior. A posição, na ordem `(created_at, id)`, só desempata dentro da mesma época |

O caso "cursor sombra à frente" do §14.3.2 (item 1) deixa de depender de ordens
divergentes: um recuo manual sobre mensagens já sequenciadas o produz, e isso se
repete enquanto a operação existir. Por isso uma reconciliação única no cutover é
insuficiente. O tratamento continua pendente em D-8 (#1221); nada aqui o decide.
Os defeitos herdados que bloqueiam produção estão no §14.4.

**Atualização da #1221 (28/12/2026).** O código da #1221 traz uma implementação
**inativa** da proposta do §14.3.4: a fronteira de unread `unread_seq`
(migration 000084), o predicado e a timeline por `message_seq` atrás de
`CHAT_MESSAGE_SEQ_UNREAD_ENABLED` (desligada por padrão), os tokens com ordem, o
seeding e o gate. **D-3, D-8 e D-9 continuam pendentes**: nem a representação nem
a ordem foram aprovadas, e abrir a capability exige essa aprovação registrada.
Com ela desligada, tudo o que este ADR descreve como comportamento atual
continua valendo.

**Atualização da #1222 (29/12/2026).** Entrega parcial. `read_cursor.updated`
está ativo: leva a posição gravada só às sessões do próprio leitor.
`read_counts.invalidated`, o sinal agregado do §10.2, está implementado e
**inativo** atrás de `CHAT_READ_COUNTS_INVALIDATION_ENABLED`, porque publicá-lo
depende de D-1, D-2 e D-5 (§10.4). Nenhuma decisão pendente foi tomada, D-6
inclusive. Onde a tabela da #1218 acima diz que os eventos não levam `read_seq`,
leia-se: `conversation.read` e `conversation.unread` não levam.

**Atualização da #1223 (29/12/2026).** O web consome `read_cursor.updated`: a
fronteira confirmada avança pelo evento, e a contagem só pela resposta do
servidor (§10.5). `read_counts.invalidated` segue inativo e sem consumidor. As
duas capabilities seguem desligadas, e nenhuma decisão pendente foi tomada, D-6
inclusive.

**Atualização da #1364 (30/12/2026): arquitetura aprovada, não implementada.** Produto
aprovou as diretrizes de D-1, D-2 e D-5 e as decisões A-1 a A-9:

- "Lido" representa exposição individual, com 500 ms contínuos na tela (A-6). Marcar como não
  lida preserva os receipts. Nada é fabricado por backfill, seeding ou cursor cumulativo;
- as exposições ficam em **tabela própria**, um bitmap por bloco de 256 sequências (A-1), e
  chegam por um **endpoint independente**, `POST …/exposures` (A-2). São exceções aprovadas ao
  §4 e substituem as faixas do §14.3.1;
- horário em minutos, só em DM direta (A-3); mensagem antiga exposta após a ativação conta (A-5);
- modelo M4 sem histórico completo de períodos, com proteção contra pendências anteriores a uma
  revogação (A-4);
- conta excluída definitivamente perde as evidências (A-7); retenção pela vida da conversa (A-8);
- policy por workspace, desativada por padrão, que condiciona coleta e consulta (A-9).

O desenho, os detalhes ainda abertos (T-1 a T-9) e o plano estão em
[`chat-read-exposure-1364.md`](../architecture/chat-read-exposure-1364.md). D-6 segue
pendente, nada foi ativado e a #1364 continua aberta.

**Atualização da #1364, etapa 1 (30/12/2026): implementada em parte, inativa.** Existem a tabela
`chat.message_exposure` (migration 000086), o store que grava nela, a detecção dos 500 ms no web
e o novo gatilho de `read_counts.invalidated`. Nenhum deles tem chamador: faltam a policy e o
contexto de acesso da #1226, o endpoint (E3) e o envio pelo cliente (E5). O cursor cumulativo não
mudou.

**Atualização da #1226, etapa 1 (30/12/2026): policy e contexto de acesso implementados, inativos.**
T-1, T-2 e T-4 foram aprovadas. A migration 000087 traz a policy em `chat.workspaces`, desativada
por padrão, e as marcas de revogação gravadas por trigger. A gravação de exposições confere
policy, sessão e contexto no mesmo statement. Continuam faltando E3, E5, o gate de coleta (E7) e o
restante da #1226: exclusão de conta, retenção, aviso e a verificação para consultas.

**Atualização da #1364, etapa 2 (30/12/2026): endpoint e envio implementados, inativos.** Existem
`POST …/exposures` (E3), o writer do web (E5) e os E2E da detecção (E4). O writer é separado do
writer do cursor, guarda um conjunto de ids e não uma posição, e nunca troca o contexto de uma
exposição. T-9 foi calibrado. `CHAT_MESSAGE_EXPOSURE_ENABLED` segue desligada em todos os ambientes:
faltam o gate de coleta (E7) e P3 a P6 da #1226. O cursor cumulativo não mudou.

**Atualização da #1226, etapa 2 (31/12/2026): P3 a P6 implementados, inativos.** T-5 a T-8 foram
aprovadas. A migration 000088 traz o índice por leitor, a remoção em lotes das exposições de uma conta
excluída definitivamente e a barreira que impede uma gravação em curso de recriá-las. A autorização
que a #1224 e a #1225 vão reutilizar existe, sem endpoint. O aviso aos usuários tem texto e
procedimento e **não foi divulgado**. A coleta segue desligada, e a E7 continua aberta. O cursor
cumulativo não mudou.

**Atualização da #1364, etapa 3 (31/12/2026): gate de coleta implementado e fechado.** A migration 000089
põe a autorização de coletar no banco, e não na configuração. `CHAT_MESSAGE_EXPOSURE_ENABLED` sozinha não
coleta nada. Abrir exige um ato aprovado que confere migrations, triggers, sequência (pela verificação
oficial), avisos e o que já foi guardado. Com o gate aberto, ampliar uma policy exige aviso de 7 dias, e
quem não foi avisado não é coletado. Um restore lógico volta fechado; um físico depende do procedimento
([runbook](../runbooks/read-exposure-rollout-1364.md)). **O aviso não foi divulgado, ninguém autorizou a
ativação e nada foi ativado.** D-6 segue pendente, e o cursor cumulativo não mudou.

**Como ler.** Cada afirmação pertence a uma destas categorias:

- **Fato:** comportamento atual, com evidência no código (arquivo e função ou
  linha) ou teste.
- **Invariante:** regra que qualquer solução futura precisa cumprir.
- **Alternativa:** opção avaliada, sem escolha.
- **Recomendação condicional:** preferência técnica que só vale se as
  condições citadas se confirmarem. Não é decisão.
- **Decisão pendente:** D-n (§14.1), com subissue responsável.
- **Limitação:** o que não foi verificado ou não pode ser garantido.

## 1. Contexto e problema

O épico #687 pede read receipts em DMs, grupos e canais (`Lido · 10:08`, `Lido
por N`) usando um cursor monotônico por usuário e conversa, sem tabela
mensagem × leitor. Também pede que um único cursor alimente o badge da sidebar,
o separador `NOVAS MENSAGENS`, o FIRST_UNREAD, o contador `↓ N` e os receipts
(#687 §12).

Antes de abrir as subissues #1216–#1232, era preciso saber o que já existe,
qual é a fonte de verdade atual e o que falta para que "lido" passe a ser uma
afirmação feita a **outra pessoa** (receipt), e não apenas um contador privado.

## 2. Estado atual da arquitetura

A issue #1082 (fechada) já implementou um cursor de leitura de ponta a ponta. O
contrato está em [`chat-conversation-read-state.md`](../api/chat-conversation-read-state.md).

```text
linha montada (virtualizer) ──▶ readVisibility (≥ 50% exposta, aba visível, foco,
   │                              leitor dono do scroll)
   ▼
useReadCursor ── maior linha exposta elegível ──▶ ReadProgress
   ▼
readCursorWriter (debounce 400 ms, 1 write em voo, 429/keepalive/pagehide)
   ▼
POST /api/chat/{channels|dm}/{id}/read  { last_read_message_id, read_cursor:"message" }
   ▼
SidebarService.MarkConversationRead (workspace derivado da sessão)
   ▼
PGXConversationReadStateStore.MarkRead — 1 statement: autoriza + resolve a
   mensagem + upsert monotônico ON CONFLICT … WHERE (cursor) < (novo)
   ▼
chat.conversation_read_state (user, conversa) → GET /api/chat/sidebar
   unread_count + read_through → sidebarReadState (fronteira confirmada)
```

## 3. Contratos, arquivos e testes existentes

| Camada       | Evidência                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Schema       | `migrations/chat/000034_conversation_read_state.up.sql` (uma linha por usuário e conversa, únicos parciais `(user_id, channel_id)` / `(user_id, dm_conversation_id)`); `000069_conversation_read_cursor.up.sql` (`cursor_created_at`, `cursor_message_id`, check de par)                                                                                                                                                        |
| Storage      | `services/chat-service/internal/storage/conversation_read_state_store.go`: `readTargets`, `markReadQuery`, `unreadPredicate`, `readStateSelect`, `MarkRead`, `effectiveReadThrough`; visibilidade em `messageVisibilityPredicate` (`favorite_store.go`)                                                                                                                                                                         |
| Serviço/HTTP | `MarkConversationRead` (`internal/service/sidebar_service.go`); `markConversationRead` e `decodeMarkReadRequest` (decoder estrito, marcador `read_cursor`) em `internal/http/sidebar_handler.go`; `internal/http/router.go:50` (180 req/min por usuário e réplica)                                                                                                                                                              |
| Ordem        | Toda listagem usa `(created_at, id)`: `message_store.go:2850` (keyset `<`), índices `idx_messages_channel` / `idx_messages_dm` `(workspace_id, alvo, created_at, id)` (`000004`)                                                                                                                                                                                                                                                |
| Web          | `apps/web/src/chat/readCursor.ts`, `message-area/read/readVisibility.ts`, `message-area/read/useReadCursor.ts`, `readCursorWriter.ts`, `sidebarReadState.ts`, `messages/messageOrder.ts`, `chatViewportState.ts`, `message-area/viewport/{navigation,openPosition}.ts` (#880)                                                                                                                                                   |
| Ack          | `internal/domain/acknowledgement.go:15-17` e `000049`: o acknowledgement não lê nem escreve `conversation_read_state`                                                                                                                                                                                                                                                                                                           |
| Testes       | Go/PostgreSQL `TestConversationReadStatePostgreSQL_*` (19, owner `Tests / Go Integration`), incluindo as duas caracterizações desta issue; pgxmock `TestPGXConversationReadStateStore_*`; Web unit/component (`readCursor`, `readCursorWriter`, `sidebarReadState`, `readVisibility`, `navigation`, `openPosition`, `ChatMessageArea*`, `useChatSidebar`); E2E `e2e/messaging/read-cursor.spec.ts`, `scroll-navigation.spec.ts` |

## 4. Fonte de verdade atual e recomendada

**Atual:** `chat.conversation_read_state` no chat-service. O backend é a
autoridade; o cliente mantém só projeções (§9). O unread é **derivado** do
cursor (`readStateSelect`) e não é guardado separadamente. O estado de scroll
não escreve leitura: `useReadCursor` só observa e nunca navega.

**Para a leitura cumulativa (unread):** manter a mesma tabela e o mesmo endpoint como a
única fonte de verdade. A linha continua sendo por `(user, conversa)`. Não criar
`PATCH /read-cursor` novo.

**Para a exposição individual (receipts), decisão de 30/12/2026 (A-1 e A-2):** tabela
própria e operação própria, `POST …/exposures`. Não duplica a fonte de verdade: são dois
fatos distintos, cada um com um só lugar. A tabela guarda blocos de 256 sequências por
leitor, e não uma linha por mensagem e leitor.

Isso **não** significa que "cursor de unread ≥ seq" já seja um receipt: o §7
mostra que o cursor cumulativo e a exposição individual não são equivalentes, e
o §8 mostra que a membership acrescenta outra dimensão. Nenhum dos dois estados é
derivado do outro: a exposição não move o cursor, e o cursor não cria exposição. A
versão anterior deste ADR exigia "mesma linha, mesma request"; A-1 e A-2 a substituem.

## 5. Estratégia de reuso

| Subissue                      | Situação após #1082                            | Encaminhamento                                                                                   |
| ----------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| #1216 esquema                 | Tabela e cursor existem                        | Ordem confiável, atribuição, backfill e rollout (§6). Expand-only, como `000069`                 |
| #1217 storage atômico         | **Existe** (`markReadQuery`)                   | Cursor por seq em modo sombra, horário do último avanço, `404` na revogação concorrente (§6.2.1) |
| #1218 API                     | **Existe** (`POST …/read`)                     | Reusar. Origem da escrita (exposição ou mark-all) e capability, se D-1 exigir (#1364, §7)        |
| #1219 detecção na viewport    | **Existe** (`readVisibility`, `useReadCursor`) | Cobertura de linhas puladas, saltos e deep links, conforme D-1 (§7)                              |
| #1220 coalescer/retry/offline | **Existe** em grande parte                     | Entregue: retry, reconnect e posição pendente entre reloads da mesma aba (§14.2)                 |
| #1221 unread/FIRST_UNREAD     | **Existe**                                     | Ordem e paginação (§6, D-9), boundary pela fronteira + predicado de elegibilidade (§9.2)         |
| #1222 realtime                | Parcial                                        | Evento do próprio cursor ativo; sinal agregado implementado e inativo (§10.4)                    |
| #1223 multi-tab/reconnect     | **Existe**                                     | Entregue no web: evento do próprio cursor conciliado com as respostas HTTP (§10.5)               |
| #1224/#1225 counts/readers    | Inexistente                                    | Versão de snapshot batch (§10.3, D-6), índices (§12)                                             |
| #1226 membership/policy       | Inexistente                                    | Modelo de elegibilidade (§8, D-2)                                                                |

## 6. Ordenação confiável das mensagens

### 6.1 Achado

`(created_at, id)` é uma ordem total e determinística, com o id como desempate
(`messageOrder.ts`, `markReadQuery`). Mas `created_at` vem de `DEFAULT now()`, ou
seja, do **início da transação** que insere, e não do momento em que outros
passam a ver a mensagem. Há dois caminhos em que uma mensagem fica visível
**atrás** de um cursor que já passou da posição dela:

1. **Commit tardio.** A transação A começa em T1, a B começa em T2 > T1 e faz
   commit primeiro. O leitor lê B e o cursor vai para `(T2, B)`. Quando A faz
   commit, `(T1, A) < cursor` e A conta como lida sem ter sido vista.
2. **Publicação de mensagem retida pelo Link Safety.** O UPDATE `promoted`
   (`link_scan_store.go:948-972`) muda `pending_link_scan → active` e mantém o
   `created_at` original. A janela dura o tempo do scan (segundos ou mais).
   Enquanto retida, a mensagem é visível **só ao autor**
   (`messageVisibilityPredicate`, `favorite_store.go:66-67`).

Para unread isso é tolerável, e o contrato #1082 já admite o "late commit". Para
um receipt não é: `Lido por N` afirmaria ao remetente que N pessoas leram uma
mensagem que nunca apareceu na tela delas. Os dois casos estão provados pelos
testes de caracterização **CURRENT** (padrão da #881)
`…_CharacterizesAPublishedWithheldMessageBehindTheCursor` e
`…_CharacterizesALateCommitBehindTheCursor` (§15). A #1216 só fornece a ordem
(`message_seq`) que permite invertê-los; a inversão cabe à #1221, quando o
unread passar a usar a seq (H1). A #1217 só prova que o cursor sombra não
cobre a mensagem do commit tardio (§6.2.1).

### 6.2 Sequência autoritativa e momento da atribuição

**Direção recomendada (#1216):** `message_seq BIGINT` por conversa, atribuído
**no momento em que a mensagem fica visível para terceiros**, a partir de um
contador por conversa (`UPDATE … SET last_seq = last_seq + 1 RETURNING`) na
mesma transação. O lock de linha do contador serializa os escritores de cada
conversa até o commit, então a ordem de seq é igual à ordem de visibilidade.
Sequences do PostgreSQL e `bigserial` **não** servem, porque também são
alocadas fora da ordem de commit. Índice único `(conversa, message_seq)`.

| Evento                                | Seq                                                                                                         |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Insert `active`                       | Atribuída na transação do insert                                                                            |
| Insert `pending_link_scan`            | Antes da ativação, a seq fica nula e só o autor vê a pendência. Após a ativação, o INSERT é recusado.       |
| Promoção da fila legada               | O worker termina a drenagem antes da ativação. A linha publicada recebe sequência no backfill do histórico. |
| Promoção legada bloqueada (`deleted`) | Se o histórico exibe o tombstone redigido para terceiros, ele recebe sequência no backfill.                 |
| Edição, reação, exclusão posterior    | Não mudam a seq. Uma mensagem apagada continua na sequência e não conta como unread                         |
| Notificação da mensagem promovida     | Inalterada: `occurred_at` continua sendo o `created_at` (`link_scan_store.go:1025-1027`)                    |

**Mecanismo (D-4, #1216):** após a ativação explícita pelo operador, um trigger
`BEFORE INSERT` atribui a seq para linhas publicadas. Os binários elegíveis de ambos os slots
usam o mesmo trigger durante o blue/green (§6.5). O custo do lock por
conversa no caminho de envio precisa ser medido (#1232).

#### Implementação da ordenação na #1216

A #1216 entrega só a infraestrutura de ordenação persistente. Não implementa
`last_read_seq`, unread, API, frontend, realtime nem ack.

A migration 000078 só expande: adiciona `message_seq` anulável, a marca de
elegibilidade histórica, o schema privado com contador, checkpoint e registro de ativação, o
guard e as funções. A 000079 cria os dois índices únicos parciais sob `SHARE`
(leituras continuam, escritas esperam o build). Nenhuma migration ativa a
sequência; o pós-`up` só aplica e verifica as ACLs.

A ativação é um passo explícito no workflow de produção. Ele compartilha a
coordenação de prepare, deploy, cutover e rollback, registra a intenção antes
do SQL e confere o manifest selado, o contrato publish-first no commit
(#807, PR #922) e os digests dos writers em execução. O banco registra as
identidades de release, a referência de aprovação, o responsável e a origem.
Sob `ACCESS EXCLUSIVE`, a ativação exige
índices válidos e com a definição esperada, ausência de `pending_link_scan` e
ACL efetiva correta. A atribuição, a validação independente `AFTER INSERT`,
a recusa de novos `pending_link_scan` e a mudança do default histórico
entram no mesmo commit. O estado persistente distingue
expandido, ativo e inconsistente; um estado inconsistente nunca é reparado
silenciosamente e exige procedimento revisado.

Após a ativação, o trigger atribui seq positiva a publicações e tombstones
visíveis. No INSERT, ele adquire os locks dos pais e das referências antes do
contador. O lock do contador dura até o commit. Retry pode deixar lacunas.
Alterações de conteúdo e exclusão lógica preservam a sequência. Mutações de
ownership em `SERIALIZABLE` que esperaram por um envio passam a conflitar no
contador (40001); o retry existente, agora com backoff exponencial limitado e
jitter, absorve o conflito sem aumentar o número de tentativas.

Tombstones que o resolvedor legado tornou visíveis antes da ativação entram
no histórico, inclusive os bloqueios com conteúdo redigido. O backfill ordena
o histórico anterior à ativação por `(created_at, id)`, do mais recente ao mais
antigo, atribuindo `-1, -2, …`. O checkpoint com a última chave e a próxima
posição é gravado na transação do lote. O advisory lock
`pg_try_advisory_xact_lock(1216, 1)` serializa lotes e fica fora do caminho de
envio. Só linhas com a marca histórica podem receber valores negativos.
O runtime não pode escrever essa marca. O timestamp participa da ordenação
dentro do histórico.

O contador, o checkpoint e o registro pertencem a `nchat_migrator` em schema
privado. A função de atribuição fica acessível via trigger, e o guard invoker
protege a sequência mesmo se o hook antigo ampliar as ACLs. O restore lógico
precisa de recuperação auditada com prova da origem para aceitar as novas
identidades de catálogo e manter os contadores. Cursor legado e unread
continuam com o contrato anterior até a #1221.

#### 6.2.1 Cursor por seq em modo sombra na #1217

A #1217 grava uma terceira reivindicação na mesma linha de
`chat.conversation_read_state` e, naquela entrega, não a lia em lugar nenhum.
Unread, `read_through`, `precise_read_cursor`, eventos, frontend e ack não
mudam. Desde a #1218, `MarkRead` lê o par de volta só para devolvê-lo na
resposta do `POST …/read`; nenhuma decisão do servidor depende dele.

**Modelo (D-7, H2).** A migration 000080 só expande: `read_seq BIGINT` e
`read_seq_advanced_at TIMESTAMPTZ`, ambos anuláveis, com CHECK de par (os dois
nulos ou os dois preenchidos), sem índice.

- `read_seq` é a maior `message_seq` aceita pela operação cumulativa de
  leitura. Vem da mensagem resolvida no banco: a nomeada, ou no mark-all a
  maior `message_seq` não nula entre as mensagens visíveis ao chamador no mesmo
  snapshot. Nunca vem do cliente, das colunas legadas, de backfill ou de
  migration.
- `read_seq_advanced_at` é o instante do banco do último avanço **estrito** de
  `read_seq`, tomado por `clock_timestamp()` dentro do `DO UPDATE`, depois do
  lock da linha, e nunca diminui (`GREATEST`). **Não prova exposição
  individual** e não é o horário em que uma mensagem específica foi vista:
  para mensagens abaixo do cursor, é só um limite superior (§7.4). Ele tem uso
  em qualquer alternativa de D-1. Em A/B é o horário exato só da mensagem no
  cursor. Em C serve ao evento do próprio cursor (#1222) e à observabilidade, e
  o receipt precisa de horário próprio. Em D não serve a receipts.

**Escrita atômica (`markReadQuery`).** Um statement autoriza, resolve e
faz o upsert, com duas guardas independentes avaliadas contra a última linha
commitada:

- **L:** `(created_at, id)` novo maior que o cursor legado. As colunas legadas
  mudam só sob L e exatamente como antes da #1217.
- **S:** `read_seq` novo não nulo e maior que o persistido.
  `read_seq = GREATEST(...)`, e o instante muda só sob S.
- O `WHERE` do upsert é `L OR S`. Sem avanço, a linha não muda, nem
  `updated_at`.
- **Custo do mark-all.** O `max()` da `read_seq` filtra a conversa por
  `m.workspace_id = $1 AND m.<alvo> = $3`, os mesmos parâmetros que a CTE
  `authorized` verifica, e não por join com ela. A autorização não depende
  desse filtro: a CTE `claim` só lê `FROM target`, e `target` só tem linha para
  conversa autorizada e mensagem visível; sem ela o `INSERT` não produz linha.
  Tudo é um statement, logo um snapshot, e o `max()` mantém o predicado de
  visibilidade. Assim o planner aplica a otimização de min/max e lê uma linha
  do fim de `messages_channel_sequence_uidx` (`Index Scan Backward`). A CTE
  `claim` continua `MATERIALIZED`: sem isso o planner duplica o `max()` em
  duas InitPlans, uma por uso de `read_seq` no `INSERT`.
  `EXPLAIN (ANALYZE, BUFFERS)` em dados sintéticos (canal de 200k mensagens
  entre 400k), planos custom e genérico (`PREPARE` +
  `plan_cache_mode = force_generic_plan`), em PG 16.13 e 18.6:

  | Nó do mark-all                     | Antes                                                         | Depois                                    |
  | ---------------------------------- | ------------------------------------------------------------- | ----------------------------------------- |
  | `max()` da `claim`                 | `messages_channel_sequence_uidx`, 200k linhas, ~6.083 buffers | `Index Scan Backward`, 1 linha, 4 buffers |
  | `target` (legado, inalterado)      | `idx_messages_channel`, 200k linhas, ~6.524 buffers           | idem                                      |
  | Custo estimado (custom / genérico) | 1465 / 1460                                                   | 741 / 738                                 |

  O mark-all continua O(mensagens da conversa) por causa da CTE `target`, que
  já era assim antes da #1217. No plano genérico, o caminho de mensagem
  nomeada também percorre a conversa por `idx_messages_channel` (6.524
  buffers, contra 4 no custom), antes e depois desta mudança, porque o plano
  não sabe se `$4` é nulo. Dados sintéticos não são benchmark; a medida em
  volume real, e o plano que o cache de prepared statements escolhe em
  produção, ficam com a #1232.

**Backfill e cobertura.** Com sequenciamento expandido e não ativado, toda
`message_seq` é nula e `read_seq` não muda. Depois da ativação, mensagens novas
recebem seq positiva e o backfill numera o histórico em `-1, -2, …`, do mais
novo ao mais antigo. Como a ativação exige a ausência de `pending_link_scan`,
qualquer número atribuído depois fica abaixo de todos os já atribuídos. Linhas
ainda sem número **não** são cobertas por `read_seq` até serem numeradas, e uma
conversa só com histórico sem número deixa `read_seq` parado enquanto o legado
avança. `read_seq` nunca é semeado das colunas legadas, e nada do histórico ou
do backfill vira evidência de receipt (D-5). Depois da ativação, uma mensagem
existente é sempre visível (não há mais `pending_link_scan`), então o caso
"mensagem não visível" só existe antes dela.

**Versões mistas e rollback.** Uma release anterior à #1217 nunca nomeia as
colunas novas: continua lendo e escrevendo as legadas, e `read_seq` só para de
avançar. Por isso `read_seq` pode ficar **incompleto**: escritas de releases
antigas, histórico sem número e conversas só com histórico. A ordem de
rollback está no runbook de produção (seção da sequência de mensagens):

1. tirar de todos os slots os binários #1217+, o que inclui os #1316+, que
   nomeiam `unread_epoch`;
2. confirmar que nenhum cliente depende de `read_seq` ou
   `read_seq_advanced_at` e que nada das #1221 e #1224 os consome;
3. aplicar o down da 000081 (`unread_epoch`), depois do down de qualquer
   migration posterior a ela;
4. só então aplicar o down da 000080;
5. por fim, considerar os downs da 000079/000078.

**O down da 000080 não é seguro por si só.** Os riscos são distintos:

- **Binário dependente.** Todo binário #1217+ nomeia as colunas em
  `markReadQuery`, e o da #1218 também no SELECT de retorno. Com o down
  aplicado e um desses pods ativo, `POST …/read` falha. A sidebar continua, pois
  `ReadStates` não nomeia as colunas.
- **Cliente dependente.** Voltar só a aplicação já faz os campos sumirem da
  resposta. O down ainda apaga os valores, e um novo up recomeça em nulo: um
  cliente que guardou `read_seq` vê o cursor desaparecer ou regredir. Havendo
  um cliente assim, o down é uma operação de contração, com revisão própria.
- **Perda de dados.** As reivindicações não são reconstruíveis.

O comentário do arquivo de down ("no release reads read_seq yet") descreve a
#1217 e ficou desatualizado. O arquivo não é editado porque `migrate.sh` guarda
o SHA-256 de cada migration; valem esta seção e o runbook.

Um novo up da 000080 recomeça todas as reivindicações em nulo. Restore lógico
de um único snapshot mantém `read_seq` coerente com `message_seq`, e a
recuperação de atribuição preserva os contadores. Um procedimento futuro que
renumere uma conversa **sem exposições** precisa zerar `read_seq` e
`read_seq_advanced_at` dela na mesma mudança aprovada, sem remapear. **Renumerar uma
conversa com exposições é proibido**, assim como apagá-las para permitir isso: a
sequência permanece estável enquanto houver evidência associada (#1364).

**Revogação concorrente (H3).** A autorização vale no snapshot do primeiro
statement. Se o acesso cai entre ele e o SELECT de retorno, `MarkRead`
devolve `ErrNotFound` (`404`) e o serviço não publica `conversation.read`.
**A escrita autorizada pelo primeiro statement pode continuar persistida**: o
`404` não a desfaz. Ela só cobre mensagens visíveis ao chamador naquele
snapshot, então não há vazamento. Como o instante é tomado depois do lock, ele
pode ser posterior ao commit da revogação; a #1226 precisa considerar isso se
comparar `read_seq_advanced_at` com `left_at`.

**Dependências (H4).** A #1224 não consome `read_seq` como receipt antes de
D-1, D-2 e D-5 e dos contratos da #1221 e da #1226. Mark-all, lacunas de
viewport, versões antigas e backfill não podem fabricar counts.

### 6.3 `last_read_at`: fronteira legada, não horário de leitura

Hoje `last_read_at` **é a fronteira legada**: "tudo criado até este instante
está lido" (`000069`:3-18; contrato, tabela _Read state rows_). Quem escreve:

- a release anterior à #1082: `now()` da request, ou seja, o relógio, não uma
  posição de mensagem;
- a release atual, numa leitura: `cursor − 1µs`, nunca diminuindo
  (`markReadQuery`, CTE `advanced`);
- a release atual, em `POST …/unread` (#1316): 1µs abaixo da mensagem visível
  **anterior** à escolhida ou, sem anterior, da própria escolhida. Regrava o
  valor, sem comparar (`markUnreadQuery`, CTE `rewound`).

Uma release antiga **lê** essa coluna durante o blue/green e no rollback. Por
isso ela não pode ser reinterpretada como "horário efetivo da leitura" sem
quebrar essa leitura. O `last_read_at` do #687 §20 é outro conceito com o mesmo
nome. O horário efetivo (o instante em que o cursor de fato avançou, por
exemplo `clock_timestamp()` só quando o `WHERE` do upsert aceita a escrita)
precisa de **coluna nova**: `read_seq_advanced_at`, criada pela #1217 (D-7,
§6.2.1), e exposta com o mesmo nome na API pela #1218. A coluna legada continua com a semântica atual até a
fase de contração, depois que nenhuma release antiga existir.

### 6.4 Dados existentes, backfill e seus limites

- **Mensagens existentes:** a seq é preenchida por `(created_at, id)` por
  conversa, em lotes e expand-only. Isso reproduz a ordem atual da timeline,
  inclusive os commits tardios e as publicações históricas, que **não** podem
  ser reordenados retroativamente: não existe registro do instante de
  visibilidade.
- **Cursor `(cursor_created_at, cursor_message_id)`:** pode ser mapeado para a
  seq da mensagem do cursor. O conjunto coberto só é equivalente **no instante
  do backfill**, porque ali a seq reproduz `(created_at, id)`. Depois do corte,
  as ordens podem divergir (§6.5.1).
- **Linhas só com fronteira legada:** podem receber o maior seq com
  `created_at ≤ last_read_at` **só para unread**.
- **Nenhum valor obtido por backfill é evidência de exposição.** A fronteira
  legada vem de um relógio (muitas vezes um mark-all), e o cursor da #1082 tem as
  limitações do §7. Receipts só podem vir de escritas feitas depois do corte
  (D-5). As mensagens anteriores ficam sem receipt, ou seja, sub-reportadas, em
  vez de exibir leituras fabricadas.

### 6.5 Rollout com versões mistas, compatibilidade e rollback

A mesma disciplina da #1082 (contrato, seção _Rollout_):

- **Expand-only.** Colunas e contador são novos e anuláveis. Nenhuma coluna
  existente muda de significado.
- **Escrita dupla.** Enquanto a release antiga puder rodar, a nova continua
  escrevendo `cursor_created_at`/`cursor_message_id` e a fronteira `cursor − 1µs`,
  além da seq. Isso garante **compatibilidade estrutural**: a release antiga lê
  e escreve colunas válidas. **Não** garante que ela veja o mesmo conjunto lido
  (§6.5.1).
- **Reivindicações da release antiga** (fronteira por relógio, cursor
  `(created_at, id)`) **nunca** contam para receipts. Como entram no unread
  durante a transição depende de D-8 (§14.2, item 2). A união que o contrato
  atual faz entre `last_read_at` e o cursor vale para duas reivindicações na
  **mesma** ordem `(created_at, id)`. Ela não autoriza unir fronteiras de
  ordens diferentes. Converter uma posição `(created_at, id)` em prefixo de seq
  pode cobrir a mais: se a mensagem do cursor foi liberada tarde, a seq dela é
  alta e o prefixo incluiria mensagens mais novas que o cursor antigo não
  cobria.
- **Mensagens inseridas pela release antiga** recebem seq pelo trigger (D-4).
  Sem trigger, ficam com seq nula até um backfill e não podem ser cobertas por
  receipts.
- **Frontend antigo:** a API não muda de forma. `last_read_message_id` continua
  aceito, e o servidor resolve a seq.
- **Frontend novo com backend antigo:** a ordem por seq e os receipts são
  anunciados por capability no payload da sidebar, como `precise_read_cursor`.
  Sem a capability, o cliente fica no comportamento atual.
- **Rollback:** a migration down remove seq, contador e trigger, e receipts
  deixam de existir (feature desligada). A escrita dupla torna o rollback
  **estruturalmente** possível, mas **não** preserva o conjunto lido (§6.5.1).
  A política de rollback semântico é a decisão pendente D-8.

#### 6.5.1 Contraexemplo: ordens divergentes e escrita dupla

**Fato.** Num prefixo por seq, o conjunto coberto deixa de ser um prefixo na
ordem `(created_at, id)` quando as duas ordens divergem. Isso acontece num
commit tardio ou numa publicação do Link Safety (§6.1).

- A é criada antes de B: `(created_at, id)` de A < de B.
- B é publicada primeiro e recebe seq 1. A é publicada depois e recebe seq 2.
- Ordem legada: A, B. Ordem de publicação: B, A.

| Leitura no modelo novo                               | Conjunto lido por seq | Espelho legado da âncora | Conjunto lido no legado | Divergência                                                                             |
| ---------------------------------------------------- | --------------------- | ------------------------ | ----------------------- | --------------------------------------------------------------------------------------- |
| Até B (seq 1)                                        | {B}                   | `(created_at_B, B)`      | {A, B}                  | A passa a contar como lida sem ter sido lida (regressão de unread)                      |
| Até A (seq 2)                                        | {A, B}                | `(created_at_A, A)`      | {A}                     | B lida passa a parecer não lida                                                         |
| Até A, espelhando o maior `(created_at, id)` coberto | {A, B}                | `(created_at_B, B)`      | {A, B}                  | Igual aqui, mas qualquer C com `(created_at, id)` entre A e B e seq > 2 seria creditada |

Uma única posição legada não representa um conjunto que não é prefixo na
ordem legada. Qualquer regra de espelhamento escolhe entre cobrir a mais
(regressão silenciosa de unread) ou cobrir a menos (lido parece não lido).
Quando as duas ordens coincidem numa conversa, os conjuntos são iguais.

**Garantias possíveis sem decisão adicional:**

- compatibilidade estrutural: schema expand-only, colunas legadas válidas e
  par do cursor consistente;
- monotonicidade de cada representação, separadamente;
- igualdade semântica só em conversas em que seq e `(created_at, id)` não
  divergiram desde o corte.

**Garantias que dependem de decisão (D-8, #1221):** equivalência dos
conjuntos lidos durante a sobreposição de versões e após o rollback.

**Invariante:** nenhuma regressão silenciosa de unread. Toda degradação
precisa ser conhecida, medida e aprovada por uma pessoa.

**Alternativas, sem escolha e sem evidência de que alguma resolva sozinha:**

1. janela de compatibilidade com restrições, por exemplo sem leituras por seq
   enquanto o rollback for possível;
2. transição coordenada, em que a ordem por seq só passa a valer depois de
   encerrada a janela de rollback;
3. política explícita de rollback com degradação conhecida (escolher entre
   cobrir a mais ou a menos) e aprovação humana;
4. representação adicional, como registrar as mensagens cuja ordem divergiu,
   se as anteriores não bastarem.

### 6.6 Paginação por keyset

Hoje o keyset é `(m.created_at, m.id) < ($4, $5)` sobre os índices
`(workspace_id, alvo, created_at, id)` (`message_store.go:2850-2854`).

- **Opção (a) do §6.7:** índice `(alvo, message_seq)` e keyset por seq.
  Mensagens com seq nula (as `pending_link_scan` do próprio autor) não entram
  no keyset por seq. Como o cliente do autor as exibe é parte de D-3/D-9.
- **Converter um token só pelo id da mensagem não é seguro.** Com o
  contraexemplo do §6.5.1, a paginação para trás pela ordem legada carregou B e
  as mais novas, e o próximo token é B. Convertido para `seq < 1`, a próxima
  página vem vazia e **A é omitida**. No sentido inverso, um token em A
  convertido para `seq < 2` devolve B, que já estava carregada: **duplicata**.
- **Versões mistas:** um pod antigo pagina por `created_at` e um novo por seq.
  Páginas consecutivas servidas por pods diferentes podem repetir ou omitir
  justamente as mensagens reordenadas. Capability com todos os pods novos é
  condição necessária, mas não suficiente: tokens e janelas já emitidos
  continuam na ordem antiga.
- **Opção (b):** o keyset continua como está.

**Decisão pendente D-9 (#1221).** É preciso uma política explícita
para:

- versionamento de tokens;
- tokens emitidos antes do corte;
- janelas de timeline já carregadas;
- versões mistas;
- invalidação e reinicialização da paginação;
- preservação de contexto e viewport;
- rollback.

Deduplicar por id esconde duplicatas, mas não recupera mensagens omitidas.
A #1221 implementa uma proposta, inativa, para cada item (§14.3.4).

### 6.7 Decisão de produto em aberto (D-3): posição da mensagem liberada

Com seq atribuída na publicação, uma mensagem retida pelo Link Safety passa a
ficar depois das publicadas enquanto ela estava retida. Para o autor, que já a
via como "em verificação" na posição original, ela muda de lugar.

- **(a)** A timeline ordena por seq e a mensagem liberada aparece no **tail**.
  Timeline, unread e receipts passam a **compartilhar a mesma ordem
  autoritativa**, e o cursor de unread continua sendo um prefixo da timeline
  (#880/#1082). Compartilhar a ordem **não** torna as três projeções
  semanticamente equivalentes:
  - os critérios de exposição, elegibilidade e avanço de estado de cada uma
    podem diferir. O unread exclui mensagens próprias e apagadas (§9.2), e o que
    produz receipt depende de D-1 (§7.5);
  - estar antes do cursor de unread não prova leitura para receipt (§7.4);
  - READ ≠ ACKNOWLEDGED (#820/#824): nenhuma das projeções deriva do
    acknowledgement;
  - a transição e o rollback continuam dependendo de D-8 (§6.5.1), e tokens e
    paginação de D-9 (§6.6).
- **(b)** A timeline continua por `created_at` e a mensagem aparece na
  **posição original**, enquanto unread e receipts usam seq. O conjunto unread
  deixa de ser um prefixo contíguo da timeline, e FIRST_UNREAD, o divider e `↓ N`
  precisam ser ajustados (#1221).

A recomendação técnica é **(a)**, condicional à decisão de produto, que
define a ordem da timeline na #1221. A recomendação não antecipa D-1, D-8 nem D-9.
Nenhuma decisão de Produto foi encontrada até 28/12/2026. A #1221 implementa (a)
atrás da capability; com ela desligada a timeline não muda.

### 6.8 Encaminhamentos

#1216: seq, contador, atribuição por trigger (D-4) e backfill de ordenação.
#1217: cursor por seq em modo sombra, gravado ao lado das colunas legadas, e o
horário do último avanço (D-7, §6.2.1). #1218: campos da resposta e SEC-02 (D-1
no §14.3). #1221: predicado de unread por seq, inversão das
caracterizações, combinação de reivindicações e rollback semântico (D-8),
ordem no cliente (D-3), tokens e paginação (D-9) e boundary.

## 7. O cursor cumulativo e a exposição individual

### 7.1 Invariantes que existem e estão testados

1. `novo = max(persistido, recebido)`, comparado no PostgreSQL contra a última
   linha commitada (`ON CONFLICT … DO UPDATE … WHERE`, `markReadQuery`, CTE `advanced`).
   Concorrência, ordem trocada e duplicatas estão testadas. Vale para leituras:
   `POST …/unread` (#1316) grava a posição sem comparar e incrementa
   `unread_epoch`, e uma leitura que informa outra época não move nada. Essa
   guarda só existe para uma linha já gravada (contrato, _Advancing the read
   point_).
2. O cursor é sempre a posição de uma mensagem resolvida **dentro** da conversa
   autorizada e visível ao chamador (`markReadQuery`, CTE `target`). Nunca é o relógio
   nem um valor do cliente.
3. Usuário e workspace vêm da sessão (`GetContextUserID`,
   `authorizeWorkspaceMember`).
4. Abrir uma rota, chegar por deep link, restaurar posição ou fazer prepend não
   leem nada enquanto a navegação é dona do scroll (`ownsScrollport`,
   `useReadCursor.ts:169`).

### 7.2 Correção: autoria exclui da contagem, não da âncora

A versão anterior deste ADR dizia que mensagens próprias nunca avançam o cursor
"no servidor e no cliente". **Isso estava errado para o servidor.**

- **Contagem de unread:** exclui autoria (`m.sender_id <> $2`,
  `readStateSelect`).
- **Âncora do cursor no servidor:** o CTE `target` exige apenas que a mensagem
  pertença à conversa e seja visível ao chamador (`markReadQuery`). Não
  há filtro de `sender_id`. Um `last_read_message_id` que aponte para mensagem
  do próprio chamador é aceito e cobre todas as mensagens alheias anteriores. A
  visibilidade isenta o autor do filtro de retenção, então até a própria
  mensagem `pending_link_scan` serve de âncora.
- **Mark-all no servidor:** resolve a "mais nova visível ao chamador"
  (CTE `target`), que pode ser uma mensagem própria, inclusive
  retida.
- **Âncora no cliente:** só o web atual filtra autoria e status
  (`readByRow` com `isEligibleUnreadMessage`, `useReadCursor.ts:159-165`;
  `chatViewportState.ts:41-46`). Isso é comportamento do cliente, não uma
  garantia do contrato. Um cliente antigo, modificado ou futuro não está
  sujeito a ele.

### 7.3 Operações que movem o cursor e o que cada uma cobre

| Operação                                 | Onde                                                                        | O que passa a ficar coberto                                                                                                                                                       | Houve exposição de cada mensagem coberta?                      |
| ---------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Exposição na viewport                    | `useReadCursor.ts:167-175`, `latestExposedMessage` (`readVisibility.ts:50`) | Tudo até a **maior** linha elegível exposta. Linhas entre o cursor anterior e ela que nunca foram montadas ou expostas (scroll rápido, arraste da scrollbar, `End`, fling) também | Só da linha mais alta e das que estavam na tela no mesmo olhar |
| Mark-all explícito                       | `useChatSidebar.ts:1092-1096` → `markAll` → `$4 = NULL`                     | Tudo até a mais nova visível, inclusive própria                                                                                                                                   | Não. É uma declaração do usuário                               |
| Marcar como não lida (#1316)             | `POST …/unread` → `markUnreadQuery`                                         | No cursor legado, tudo até a mensagem visível anterior à escolhida. Pode recuá-lo ou avançá-lo (§14.4). Não move `read_seq`                                                       | Não. É uma declaração do usuário                               |
| Salto (`↓`, citação, pin) e deep link    | Navegação é dona do scroll durante o trajeto; depois, regra de exposição    | No destino, a exposição leva o cursor até lá e cobre a lacuna **não carregada** entre o cursor anterior e o destino                                                               | Não, para as mensagens da lacuna                               |
| Âncora própria                           | Servidor aceita (§7.2); o web atual não envia                               | Tudo antes da mensagem própria                                                                                                                                                    | Não                                                            |
| Estado legado (fronteira)                | Release anterior à #1082: `now()` da request                                | Tudo criado até aquele instante                                                                                                                                                   | Não. É um relógio, muitas vezes de um "abrir = ler"            |
| Mensagem tornada visível atrás do cursor | §6.1                                                                        | A mensagem atrasada                                                                                                                                                               | Não. Ela nem era visível quando o cursor passou                |

### 7.4 Por que `last_read_seq ≥ message_seq` não prova exposição individual

O cursor é uma **reivindicação de prefixo cumulativa**: o máximo de posições
vindas das operações do §7.3. A linha guarda só esse máximo. Para uma mensagem
`m` com `m.seq ≤ last_read_seq`, nada na linha diz qual operação cobriu `m`,
nem se `m` esteve entre as linhas expostas.

A seq resolve **só** o §6, porque nenhuma mensagem passa a ficar atrás do
cursor depois de ele passar. Ela não reduz o conjunto coberto pelas demais
operações. Contraexemplo, já com seq: as mensagens 41–100 estão no canal e o
cursor está em 40. O leitor arrasta a scrollbar até o fim, vê 98–100, e o
cursor vai para 100. `last_read_seq ≥ seq` passa a ser verdadeiro para 41–97,
que nunca apareceram. Outro caso: um mark-all pela sidebar, sem abrir a
conversa, cobre tudo.

O próprio #687 é **internamente incompatível** neste ponto. O §16 define
`count = leitores onde last_read_message_seq >= message.message_seq`
(cumulativo), enquanto o §11 ("efetivamente alcançada/visualizada", "abrir uma
mensagem antiga não pode marcar automaticamente todo conteúdo posterior") e o
§21 ("realmente visualizar") pedem exposição. Esta incompatibilidade fica
registrada como D-1. Cursor cumulativo e exposição individual **não** são
tratados como equivalentes.

### 7.5 Quais operações podem produzir receipt

| Operação                                                         | Classificação                                                                                |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Exposição da própria mensagem `m` (regra do §2)                  | **Pode produzir.** É a melhor evidência disponível, mas ainda é afirmação do cliente (§11)   |
| Mensagens expostas de forma contígua no mesmo percurso do leitor | **Pode produzir**, se D-1 adotar a regra de contiguidade                                     |
| Mensagens puladas por scroll rápido ou scrollbar                 | **Exige decisão** (D-1)                                                                      |
| Mark-all                                                         | **Exige decisão de produto** (D-1): declaração explícita, não exposição                      |
| Marcar como não lida (#1316)                                     | Não é exposição. Se afeta um "Lido" já afirmado, **exige decisão de produto** (D-1, §14.3.1) |
| Lacuna atravessada por salto ou deep link                        | **Não produz** (#687 §11)                                                                    |
| Âncora própria                                                   | **Não produz.** A #1217 mantém a aceitação; a #1364 decide (D-1) se passa a recusar          |
| Fronteira legada e qualquer backfill                             | **Não produz** (§6.4)                                                                        |
| Mensagem tornada visível atrás do cursor                         | **Não produz** (§6)                                                                          |
| Enviar ou responder na conversa                                  | Hoje não move o cursor. **Exige decisão de produto** (D-1)                                   |

### 7.6 Alternativas para D-1 (decidida em 30/12/2026)

| Alternativa                                                                                                                                                                                                                                    | Atende §16    | Atende §11/§21 | Custo e risco                                                                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A.** Receipt = cursor de unread. A UI comunica "leu até aqui"                                                                                                                                                                                | Sim           | Não            | Menor custo. Afirma leitura nos casos "não" do §7.5                                                                                                 |
| **B.** Cursor único com regra de contiguidade no cliente: só avança até a maior linha tal que todas as elegíveis entre o cursor e ela foram expostas                                                                                           | Sim           | Parcial        | Muda o unread: saltos deixam unread, o que afeta `↓ N` e #880. O mark-all continua movendo o mesmo cursor, então não pode ser excluído dos receipts |
| **C.** Mesma linha, segunda reivindicação monotônica `receipt_seq ≤ cursor de unread`, avançada só por escritas de exposição contígua (origem declarada na mesma `POST …/read`). Nunca avança por mark-all, legado, backfill ou âncora própria | Não (literal) | Sim            | Uma coluna e uma origem no protocolo. Unread e receipt divergem só num sentido (receipt ≤ unread) e por regra, sem segunda fonte                    |
| **D.** Conjunto exato de mensagens expostas (§8, M4). **Aprovada**, como bitmap em tabela própria (A-1)                                                                                                                                        | Não (literal) | Sim            | Resolve também a reentrada. É uma estrutura nova e mais cara                                                                                        |

**Decidido em 30/12/2026: D**, com a representação de A-1 (§14.3.1). **C isolada não representa exposição individual**: a contiguidade que a
tabela supõe não cobre lacunas, ordens divergentes, limite inferior nem deep
links. A decisão coube a Produto (o que "Lido"
afirma ao remetente e se mark-all conta) e das subissues:

- **#1217:** coluna do horário do último avanço (§6.2.1); `404`
  quando o segundo statement perde a autorização (§11). A aceitação da âncora
  própria não muda.
- **#1364** (recebeu D-1 da #1218): recusar ou não âncora não elegível; origem
  da escrita no corpo, sob o decoder estrito da #1218. Um campo novo
  recebe `400` de uma release antiga, como o marcador `read_cursor`, mas só se o
  corpo chegar com tamanho conhecido; por isso precisa de capability. A SEC-02 da Security Review da #1217 está
  **corrigida**: antes, o decoder só lia o corpo com `Content-Length` positivo,
  e um corpo `chunked` virava mark-all. Agora `decodeMarkReadRequest` lê o
  corpo sempre, e recusa posição nula, marcador sem posição e campo repetido.
  Um pod anterior à #1218 ainda tem o comportamento antigo durante o rollout e
  depois de um rollback: `200` com mark-all, que o marcador não evita.
- **#1219:** regra de contiguidade, cobertura de saltos e deep links, e testes
  de "pulou sem ver".

## 8. Membership atual e histórico

### 8.1 Fatos

| Fato                                                              | Evidência                                                | Consequência                                                         |
| ----------------------------------------------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------- |
| Canal: a linha existe ou não existe (sem status). Sair = `DELETE` | `channel_leave_store.go:74`, `member_store.go:1276,1323` | Não há histórico de entrada e saída em canal                         |
| Canal público é legível por papel, sem linha                      | `channel_visible_to_user` (`000022`)                     | O "membro" de um canal público é indefinido (#883)                   |
| DM/grupo: `status`/`left_at`. Reentrada sobrescreve `joined_at`   | `dm_store.go:757-766`                                    | O período anterior se perde                                          |
| O histórico anterior à entrada é visível                          | Nenhum filtro por `joined_at` nas listagens              | Quem entra pode ler e realmente ver mensagens antigas                |
| A linha de read state sobrevive à saída                           | Sem FK de membership. Só `ON DELETE CASCADE` da conversa | O cursor do período anterior continua lá na reentrada                |
| A autorização da escrita é avaliada no momento da escrita         | CTE `authorized` (`markReadQuery`)                       | Toda reivindicação foi escrita por alguém elegível naquele momento   |
| Eventos `conversation_member_added/left/removed`                  | `chat.messages` `kind='system'` (`000038`)               | Histórico parcial. Não é ledger (workspace suspenso não gera evento) |

### 8.2 Acesso atual e leitura histórica

São perguntas diferentes:

- **Acesso atual** decide quem pode escrever agora, que é o `authorized` de
  hoje, e quem pode ver nomes de leitores (policy, #1226).
- **Leitura histórica** é um fato do passado. Quem leu e saiu continua tendo
  lido (#687 §20), então a contagem **não** pode fazer join com a membership
  atual.

O problema não é a elegibilidade de quem escreve, que já é checada na escrita.
O problema é **o que uma reivindicação cumulativa cobre**: um prefixo escrito
no período 2 cobre mensagens do período 1 e da ausência.

### 8.3 Cenário obrigatório

O leitor viu a mensagem 40, saiu com o tail em 60 e voltou com o tail em 100.
Na reabertura, o cursor ainda está em 40, então FIRST_UNREAD = 41. Depois o
leitor avançou até 101.

| Modelo                                                                                              | 1–40 (vistas antes de sair) | 41–100 (enviadas antes da reentrada)                                                     | 101   | Violação                                                                                                                                   |
| --------------------------------------------------------------------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| **M1. Piso único** `read_floor_seq` = tail no primeiro avanço pós-reentrada (recomendação anterior) | **Apagadas**                | Nunca contam, mesmo se o leitor rolar de 41 a 100 e as vir                               | Conta | §20 (recibo regride) e §21 (vistas e acessíveis, não contam)                                                                               |
| **M2. Só o cursor** (hoje)                                                                          | Contam                      | **Todas** contam, inclusive se o leitor saltou para o tail sem ver                       | Conta | §21 e §11 quando não houve exposição                                                                                                       |
| **M3. Períodos de elegibilidade com reivindicação congelada na saída**                              | Contam (período 1)          | Contam só com evidência de exposição no período 2 (depende de D-1). Nunca por inferência | Conta | Nenhuma, se D-1 fornecer evidência por exposição                                                                                           |
| **M4. Sequências efetivamente expostas** (**aprovado em A-4**, como bitmap por bloco)               | Contam (`[1,40]`)           | Contam exatamente as faixas vistas                                                       | Conta | Nenhuma, **se** as faixas forem preservadas sem fusão através de lacunas e sem descarte (§8.4). O armazenamento não tem limite demonstrado |

O piso único **deixa de ser recomendado**: ele apaga recibos válidos e ainda
não credita leituras reais de histórico acessível. Sem piso, o cursor credita
períodos sem exposição.

### 8.4 Decisão D-2: M4 (#1226)

**Aprovado em 30/12/2026 (A-4): M4, sem histórico completo de períodos**, com proteção
contra exposições pendentes anteriores a uma revogação. A implementação é da **#1226**,
com a #1364. Requisitos:

1. preservar os recibos válidos de períodos anteriores (§20);
2. não creditar automaticamente mensagens nunca vistas, nem da ausência nem do
   histórico anterior à primeira entrada (§21);
3. permitir que histórico acessível e de fato visto após a entrada ou
   reentrada conte (§21);
4. ter um registro de períodos. Hoje o canal apaga a linha e a DM sobrescreve
   `joined_at`, então esse registro não existe. **Dispensado por A-4**, porque cada
   exposição é gravada sob acesso comprovado. Continua obrigatório que o servidor
   distinga o acesso anterior a uma revogação do acesso restabelecido;
5. definir o "membro" de canal público (#883);
6. não fazer join com a membership atual para contar, embora a policy de
   nomes de ex-membros possa restringir **quem aparece**, não **quantos**.

**Invariantes obrigatórias** para qualquer modelo, armazenamento ou
compactação:

- **I-1. Preservar recibos históricos válidos.** Uma leitura com evidência não
  pode ser descartada para economizar espaço.
- **I-2. Preservar lacunas sem evidência.** Nenhuma operação pode preencher o
  intervalo entre duas faixas.
- **I-3. Elegibilidade histórica ≠ autorização atual.** A membership atual
  decide quem escreve e quem vê nomes. Não decide o que foi lido.
- **I-4. Pertencer a um intervalo não é evidência.** Uma mensagem só é
  creditada com a evidência exigida por D-1, nunca por estar entre duas
  posições lidas.

**Contraexemplo de compactação.** O leitor tem a faixa válida `[1,40]`, sai,
volta e passa a ter `[101,110]`:

- fundir em `[1,110]` credita 41–100 sem evidência e viola I-2 e I-4;
- descartar `[1,40]` para limitar o armazenamento remove recibos válidos e
  viola I-1.

Nenhuma compactação que funda faixas através de lacunas ou descarte faixas
válidas é aceitável. Este ADR **não** promete ao mesmo tempo armazenamento
estritamente limitado e preservação exata: o número de faixas cresce com as
alternâncias entre leitura e salto e com os períodos de membership, e nenhum
limite foi demonstrado.

**Resolvido na #1364:** o bitmap preserva exposições e lacunas sem compactação, portanto
cumpre as I-1 a I-4. Ele limita o tamanho **por bloco**, não o da tabela, que cresce com os
blocos ocupados por leitor.

**Implementados na #1226, inativos:** o mecanismo que identifica a revogação (T-1) e a policy no
servidor (T-4) e a remoção por exclusão de conta (T-5), que nenhum fluxo chama ainda. Ver [`chat-read-exposure-1364.md`](../architecture/chat-read-exposure-1364.md), §§7, 8 e 14.1. A
remoção por exclusão definitiva de conta (A-7) é a exceção aprovada à I-1: atende à
privacidade, não ao espaço.

## 9. Projeções do cliente: unread, FIRST_UNREAD e virtualização

Todas as projeções abaixo derivam de **duas entradas**: o cursor (local ou
confirmado pelo servidor) e o conjunto de mensagens (do servidor ou da janela
carregada). Nenhuma delas é uma fonte de verdade independente.

| Projeção                    | Definição                                                                                                                                                                             | Evidência                                                                      |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Contagem confirmada (badge) | `unread_count` da última resposta do servidor na fronteira confirmada, mais chegadas realtime elegíveis ainda não passadas pelo cursor                                                | `sidebarReadState.ts:306-329` (`countArrival`, `applyArrival`)                 |
| `read_through`              | Ponto confirmado pelo servidor. Dentro de uma `unread_epoch`, nunca recua; uma época maior o substitui, mesmo com posição anterior. Respostas atrás dele nessa ordem são descartadas  | contrato, _Confirmed read frontier_; `effectiveReadThrough`                    |
| Progresso observado         | Cursor local (`ReadProgress`), à frente do servidor até a escrita responder. Não tira nada da contagem confirmada                                                                     | `sidebarReadState.ts:331-342` (`applyReadProgress`)                            |
| Contagem de abertura        | Snapshot do badge ao abrir (`unreadCountAtOpen`). Serve **só** para posicionar FIRST_UNREAD e `NOVAS MENSAGENS`                                                                       | `openPosition.ts:104-118`                                                      |
| Janela carregada            | Mensagens em memória. Pode ter lacunas após um deep link, e só as linhas montadas são medidas                                                                                         | `readCursor.ts:120-133` (`pointInWindow`)                                      |
| Resolução de FIRST_UNREAD   | Conta N elegíveis a partir do tail da janela (`findFirstUnreadBoundary`). Busca no máximo `MAX_BOUNDARY_SEARCH_PAGES = 10` páginas. Esgotada, cai na mais antiga carregada ou no tail | `chatViewportState.ts:62-76`; `readCursor.ts:110-118`                          |
| `↓ N`                       | Com cursor: elegíveis **carregadas** depois do cursor. Sem cursor: contagem de abertura mais chegadas depois do tail de abertura. Não é "mensagens abaixo da viewport"                | `readCursor.ts:146-157` (`projectUnread`); E2E `scroll-navigation.spec.ts:738` |

### 9.1 Divergências legítimas

As projeções podem divergir **sem** indicar uma segunda fonte de verdade:

| Situação                           | Divergência                                                                                                         | Converge quando                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Escrita em voo                     | Progresso observado à frente do `read_through`, badge acima de `↓ N`                                                | A resposta da escrita vira a nova base (400 ms + RTT)             |
| Lacuna na janela (deep link)       | `↓ N` < badge: a janela não tem as mensagens da lacuna                                                              | Paginação ou refetch                                              |
| Exclusão sem evento                | A janela tem uma mensagem que a contagem não tem                                                                    | Refetch ou próxima resposta de escrita                            |
| Commit tardio ou publicação (§6)   | A contagem do servidor pode incluir uma mensagem que a janela ainda não tem, ou excluí-la por estar atrás do cursor | Refetch. Correção estrutural pela seq (#1216)                     |
| Outra aba ou dispositivo leu mais  | `read_through` à frente do progresso local. A timeline adota sem reescrever                                         | Evento (#1223), refetch, reconnect ou `pageshow`                  |
| Contagem de abertura desatualizada | FIRST_UNREAD por contagem pode cair uma ou mais linhas fora                                                         | Fallback para a mais antiga carregada (`openPosition.ts:113-117`) |
| Servidor sem `precise_read_cursor` | A contagem do servidor fica como está, sem projeção parcial                                                         | Primeiro payload preciso                                          |

**Regra de reconciliação (existente):** uma resposta do servidor na fronteira
confirmada, ou depois dela, substitui a base. Respostas atrás dela são
ignoradas. "Depois" e "atrás" são na ordem `(unread_epoch, posição)`
(`isReadStateBehind`). Uma contagem que não pôde ser resolvida pede **um** refetch
coalescido (contrato, _Reconciliation_).

### 9.2 Impacto da seq e dos receipts (#1221)

- **Ordenação ≠ elegibilidade.** A seq só ordena. FIRST_UNREAD **não** é a
  menor seq acima do cursor. É a **primeira mensagem elegível acima da
  fronteira**, ou seja, a primeira, na ordem da timeline, que satisfaz o
  predicado autoritativo de unread. Hoje esse predicado é o do servidor
  (`readStateSelect`): status `active`, `sender_id` diferente do
  leitor, não coberta por nenhuma das reivindicações e na conversa visível.
  O cliente o espelha em `isEligibleUnreadMessage`, que exclui mensagens
  próprias e apagadas. Mensagens próprias, apagadas, retidas ou invisíveis ao
  leitor podem estar acima da fronteira e nunca são FIRST_UNREAD.
- **Recomendação condicional (#1221):** resolver FIRST_UNREAD pela fronteira
  mais esse predicado, e não pela contagem de abertura. Isso elimina a
  divergência "contagem desatualizada" e permite trocar a busca limitada por um
  endpoint de boundary, como o `ponytail:` de `chatViewportState.ts` já aponta.
  O predicado definitivo e seus testes ficam com a #1221: igualdade entre
  servidor e cliente, mensagens de sistema, edições e exclusões.
- **Implementado e inativo na #1221:** com a capability ligada, o servidor envia
  `first_unread_seq`, calculada pelo mesmo predicado da contagem e sem o teto de 100. O cliente abre na primeira mensagem elegível a partir dela, ou busca
  páginas mais antigas enquanto a janela não a alcança. A contagem continua
  servindo só ao badge. No modo legado nada muda, inclusive o defeito da #1374.
- Com a opção (b) do §6.7, o unread deixa de ser um sufixo contíguo da
  timeline, e `projectUnread` e o divider precisam operar por seq.
- Receipts (#1227/#1228) devem ser renderizados em overlay/top-layer, sem
  alterar a altura das linhas (invariante de geometria do #687 e padrão #839).
- O cursor continua medindo só linhas montadas. Não há listener por mensagem
  nem carga integral do histórico.

## 10. Concorrência, idempotência, realtime e reconciliação

### 10.1 O que existe

`POST …/read` é idempotente e monotônico. `POST …/unread` não é nenhum dos dois:
cada chamada aceita regrava a posição e incrementa `unread_epoch` (§14.4). O cliente descarta respostas atrás da
fronteira confirmada (`isBehind`, `acceptSidebarAnswer`), faz no máximo uma
escrita por janela, respeita `429`/`Retry-After`, usa keepalive em `pagehide` e
descarta pendências quando a sessão muda. Callbacks de outra conversa são
descartados por `conversationKey`/`scope.isCurrent`. `conversation.read` e
`conversation.unread` chegam só às sessões do próprio leitor, não levam posição,
época nem contagem, e apenas pedem um refetch da sidebar. Quem os perde converge
em refetch, reconnect, `pageshow` ou reload. Desde a #1222, `read_cursor.updated`
leva a posição às mesmas sessões (§10.4), e o web a aplica desde a #1223 (§10.5).

### 10.2 Propriedades que o realtime futuro precisa separar

| Propriedade                     | Regra                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Subissue          |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| Monotonicidade do **cursor**    | **`read_seq`:** nunca recua no servidor, então `max(local, evento)` é correto. **Cursor legado:** pode recuar a cada "marcar como não lida", e `max(local, evento)` desfaria o recuo. Compare por `(unread_epoch, posição)`: a época maior vence, mesmo com posição anterior; na mesma época, vence a posição maior. Um evento que leve a posição legada precisa levar a época; sem ela, só pode pedir refetch, como hoje. O cliente não escreve de volta, como já faz com `serverReadThrough` | #1222/#1223       |
| Idempotência de **eventos**     | Para o cursor, a comparação acima absorve duplicatas e atrasos de **eventos**; não torna idempotente a operação `/unread` (§14.4). Para **counts**, não: um evento "leitor X avançou" aplicado duas vezes por incremento conta X duas vezes. O cliente **não** incrementa counts a partir de eventos                                                                                                                                                                                           | #1222             |
| Invalidação de **counts**       | O evento para remetentes é um sinal de invalidação por sala, **sem identidade do leitor** (padrão `PublishAcknowledgementUpdated`, `hub.go:950`), com reautorização por assinante. Ele carrega no máximo a faixa de seq afetada. O cliente marca como desatualizados os counts visíveis dessa faixa e busca de novo pelo batch autorizado (§12)                                                                                                                                                | #1222/#1224       |
| Coalescência                    | No servidor, no máximo um sinal por conversa por janela, para limitar o fan-out N leitores × M membros. No cliente, uma busca batch em voo e no máximo uma pendente por conversa, como a reconciliação da sidebar                                                                                                                                                                                                                                                                              | #1222/#1224       |
| Ordem das **respostas batch**   | Duas buscas sobrepostas podem responder fora de ordem. `max()` **não** resolve: um count pode cair legitimamente (exclusão, policy de nomes, M3/M4, mudança de elegibilidade) e duas respostas são snapshots diferentes. A estratégia de versão está em §10.3 e é pendente (D-6)                                                                                                                                                                                                               | #1222–#1224 (D-6) |
| Descarte de respostas obsoletas | Depende de D-6 (§10.3). Já existe e continua valendo: descarte por troca de conversa (`conversationKey`) e de sessão (`onAuthChange`)                                                                                                                                                                                                                                                                                                                                                          | #1223/#1224       |
| Reconnect e resync              | Eventos perdidos durante a desconexão não são reenviados. No reconnect, o refetch da sidebar (já existe) traz o próprio cursor, e todos os counts da conversa aberta são invalidados e buscados de novo. Não existe replay de eventos                                                                                                                                                                                                                                                          | #1223             |
| Multi-tab                       | Cada aba converge pelo evento por usuário (padrão `PublishConversationAvailable`, `hub.go:1008`), publicado **após o commit**, tanto quando o cursor subiu quanto quando a `unread_epoch` aumentou. Sem o evento, converge pelo refetch atual                                                                                                                                                                                                                                                  | #1222/#1223       |

O evento sugerido no #687 §15, com `user_id` em broadcast, ignoraria a policy
de lista nominal (§11). Os requisitos do §15 (idempotente, stale não reduz,
duplicata não duplica, resync converge) exigem a separação acima: `read_seq`
por `max()`, o cursor legado por `(unread_epoch, posição)` e os counts por
invalidação e refetch. "Stale não reduz" vale dentro de uma época: um recuo
manual mais novo reduz a posição legitimamente. A consistência das respostas
batch depende de D-6 (§10.3).

### 10.3 Versão do snapshot batch (pendente: D-6)

**Retirado:** a versão anterior deste ADR sugeria um contador incrementado
apenas quando algum cursor avança. **Isso não basta.** Deleções, mudanças de
membership, de elegibilidade ou de policy alteram counts sem avanço de cursor.
Duas respostas diferentes compartilhariam a mesma versão, e a antiga seria
aceita como atual.

**Invariante:** dentro do mesmo escopo de consulta, snapshots semanticamente
diferentes não podem compartilhar uma versão aceita como equivalente. A versão
precisa refletir **toda** mudança que afete o resultado no modelo escolhido
(D-1/D-2), e versão e counts precisam vir do **mesmo snapshot consistente**.

**Conceitos distintos:**

| Conceito                      | O que identifica                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------- |
| Versão do estado autoritativo | O estado do servidor que produziu os counts. É o único que permite comparar respostas |
| Geração da request            | A ordem em que o cliente emitiu as buscas. Não diz nada sobre o estado do servidor    |
| Escopo da consulta            | Quais mensagens e qual policy. Versões de escopos diferentes não se comparam          |
| Identidade da conversa        | Conversa, workspace e sessão. Mudou, descarta                                         |
| Descarte de obsoletas         | A regra que combina os anteriores. Só é segura se a versão cumprir o invariante acima |

**Não se assume** que `>=`, `max()` ou um contador local isolado resolva
consistência distribuída entre réplicas, transações concorrentes e Valkey.

**Pendente em D-6 (#1222–#1224):** o mecanismo, por exemplo uma versão
derivada de todas as entradas, um contador incrementado por toda transição
relevante ou nenhuma comparação de versão, com refetch após invalidação. Antes
da escolha, é preciso demonstrar consistência e custo. Nenhum mecanismo é
imposto aqui.

### 10.4 O que a #1222 entrega

O contrato está em
[`chat-conversation-read-state.md`](../api/chat-conversation-read-state.md#other-sessions-of-the-reader).

| Evento                    | Destinatários                                    | Conteúdo                                   | Estado                                                     |
| ------------------------- | ------------------------------------------------ | ------------------------------------------ | ---------------------------------------------------------- |
| `read_cursor.updated`     | Sessões do próprio leitor                        | `unread_epoch`, `read_through`, `read_seq` | Ativo                                                      |
| `read_counts.invalidated` | Assinantes da conversa, reautorizados na entrega | Só a rota                                  | Inativo: `CHAT_READ_COUNTS_INVALIDATION_ENABLED` desligada |

- **Origem.** O próprio upsert informa se mudou a linha (`RETURNING`), e o evento
  leva o estado relido depois do commit. Uma leitura repetida ou recusada não
  publica o cursor.
- **Por que o sinal agregado fica inativo.** Sem identidade ele ainda revela
  comportamento: numa conversa direta só existe um outro leitor possível. O que
  "Lido" pode afirmar a terceiros (D-1), sobre quem (D-2) e desde quando (D-5) não
  está decidido, e não há consumidor antes da #1224.
- **Faixa de seq.** O §10.2 a permite; a #1222 não a envia, porque ela diria até
  onde alguém leu. Sem ela, o cliente invalida todos os counts visíveis.
- **Coalescência por réplica.** Um sinal por conversa, por janela de 2 s e por
  réplica. **Não é uma garantia global:** com R réplicas, um assinante pode receber
  R sinais por janela. Um limite global pediria estado compartilhado no Valkey, e
  a necessidade não foi demonstrada.
- **Gatilho, desde a #1364.** D-1 escolheu exposição. O avanço do cursor não aciona mais
  o sinal; só a gravação confirmada de uma exposição nova por `POST …/exposures` o faz, e a
  rota está desligada. A mudança de policy e a remoção por exclusão de conta têm a origem pronta e
  sem chamador (#1226).

**D-6 continua pendente.** Os dois eventos não levam versão de snapshot.
`unread_epoch` e `read_seq` ordenam a posição de um leitor, não counts. Uma opção a
avaliar, **não aprovada**, é não comparar versões: manter uma busca em voo e no
máximo uma pendente por conversa e descartar a resposta pedida antes da última
invalidação. Ela dispensa contador no servidor, mas não ordena respostas de
réplicas com snapshots diferentes nem cobre mudanças que não emitem sinal, como
exclusão e membership.

### 10.5 O que a #1223 entrega

O comportamento está em
[`chat-conversation-read-state.md`](../api/chat-conversation-read-state.md#web-client),
_Read cursor events_. Não há store novo: a linha da sidebar continua sendo a única
projeção, com o mesmo comparador, o mesmo writer e o mesmo refetch.

- **Duas fronteiras, uma contagem.** O evento não leva contagem. A posição dele fica
  ao lado da base (`confirmed`), e a base (`serverRead`) só muda com uma resposta
  HTTP nessa posição ou depois dela. Juntar as duas faria a contagem antiga passar
  por snapshot da posição nova.
- **Ordem.** `(unread_epoch, posição)` para a fronteira; `read_seq` à parte, por
  máximo. O `read_seq` guardado não alimenta nenhuma projeção e não prova exposição
  (§7.4).
- **Ordens diferentes não se comparam.** Uma posição com `message_seq` e outra sem
  não estão antes nem depois uma da outra. O cliente mantém a que tem e aceita a da
  outra ordem só de uma request enviada depois da última confirmação. Isso vale
  também para respostas HTTP, que antes caíam na comparação por `created_at`. D-8 e
  D-9 seguem pendentes.
- **Época e timeline no mesmo commit.** O writer adota a época nova quando a timeline
  aberta também a adota. Antes disso, uma leitura ainda em curso sairia sob a época
  nova e desfaria o "marcar como não lida"; sob a antiga, o servidor a recusa.
- **Limites.** Entre o evento e a resposta, badge e `↓ N` podem divergir (§9.1). Se o
  refetch e a sua única repetição falharem, a contagem antiga fica até o próximo
  gatilho. Continuam valendo DR-I-002, DR-I-006 e os limites do §14.4.

**Implicações para D-6 (sem decidir).** O que a #1223 usa para ordenar respostas é
causal e local: a request foi enviada antes ou depois de o cliente conhecer a
fronteira. Isso funciona porque cada resposta traz a posição a que a contagem se
refere, e a posição é comparável. Um snapshot de read counts não tem posição
equivalente: `read_seq` e `unread_epoch` são de um leitor, e o relógio de requests
é uma geração local, não uma versão do servidor (§10.3). O refetch da sidebar mostra
que uma busca em voo e uma pendente bastam para coalescer; não mostra que bastam
para ordenar.

## 11. Segurança e privacidade (threat model proporcional)

**Assets:** read state por pessoa (sinal comportamental), conteúdo e
existência de conversas, identidade dos leitores.
**Trust boundaries:** browser ↔ chat-service (HTTP/WS), réplicas ↔ Valkey bus,
chat-service ↔ PostgreSQL.

| Ameaça                                                   | Controle existente                                                                                                                                   | Lacuna / mitigação                                                                                                                                                               |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| BOLA/IDOR (conversa ou mensagem alheia, outro workspace) | Autorização e resolução da mensagem no mesmo statement. `404` igual para todos os casos. Testado (`RefusesMessagesAndConversationsOutsideTheCaller`) | Endpoints novos (#1224/#1225) precisam do mesmo padrão e também da policy                                                                                                        |
| Leitor ou workspace fornecidos pelo cliente              | Usuário vem do contexto, workspace do servidor. O decoder estrito recusa campos desconhecidos                                                        | —                                                                                                                                                                                |
| Manipular o cursor para frente (marcar sem ler)          | Só afeta o próprio estado                                                                                                                            | Com receipts, um cliente modificado pode afirmar leitura, inclusive por âncora própria (§7.2). É inerente a qualquer receipt e fica documentado (não é prova jurídica, #687 §43) |
| Manipular o cursor para trás                             | Leituras: monotonicidade no SQL. `POST …/unread` move o cursor legado de propósito, só no estado do próprio usuário                                  | —                                                                                                                                                                                |
| TOCTOU revogação × escrita                               | Autorização no snapshot do statement. A escrita só toca a própria linha                                                                              | Revogação concorrente: o primeiro statement grava e o segundo devolve `404` sem publicar (#1217, H3). A escrita autorizada pode persistir. Não vaza dados                        |
| Replay ou duplicata                                      | `POST …/read`: idempotente. `POST …/unread`: **não**                                                                                                 | Um `/unread` repetido ou atrasado pode desfazer uma leitura mais nova ou avançar o cursor (§14.4). Counts por evento não podem ser incrementais (§10.2)                          |
| Vazamento de PII em broadcast                            | O ack já evita resumo em broadcast                                                                                                                   | O realtime de receipts não deve levar `user_id`/nome (§10)                                                                                                                       |
| Abuso de requests / fan-out                              | 180/min por usuário e réplica, debounce no cliente                                                                                                   | O limite é por réplica (N réplicas = N×). Coalescer o sinal de receipts. O batch de counts precisa de limite de ids                                                              |
| Inferência de leitura por ex-membro ou recém-chegado     | —                                                                                                                                                    | Modelo de elegibilidade D-2 e policy (§8, #1226)                                                                                                                                 |

Nenhum teste ofensivo foi executado contra ambientes reais.

## 12. Performance e escalabilidade

- O avanço de cursor é O(1) linhas por request, com no máximo 1 request por
  janela de 400 ms por conversa.
- O unread da sidebar é um `COUNT` correlacionado por conversa sobre
  `idx_messages_*`, a partir do ponto lido. O custo é proporcional ao unread de
  cada conversa. Em um canal grande nunca lido isso vira um scan longo
  (**preexistente**, não alterado aqui). Com seq, o unread pode virar
  `last_seq − last_read_seq − (excluídos)` ou um count limitado (`99+`).
- O contador de seq por conversa serializa os inserts da conversa até o commit
  (§6.2). O custo em conversas quentes deve ser medido (#1232).
- **Count de receipts (#1224):** uma query por lote de mensagens visíveis,
  nunca por mensagem. Com o modelo aprovado (A-1), usa o único
  `(conversa, bloco, leitor)` da tabela de exposição e não precisa de GiST.
- Lista nominal (#1225): keyset por `(horário efetivo, user_id)`, sob demanda.

## 13. Alternativas descartadas

| Alternativa                                                          | Por que foi descartada                                                                       |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Tabela `message_read_receipts (message_id, user_id)`                 | Cresce como mensagens × membros. Proibida pelo #687                                          |
| Nova tabela `conversation_read_state_v2` / novo `PATCH /read-cursor` | Duplica a fonte de verdade. O schema e o endpoint atuais já são monotônicos e autorizados    |
| Manter `(created_at, id)` para receipts                              | Afirma leitura de mensagens nunca vistas (§6, provado)                                       |
| `created_at = clock_timestamp()` no insert                           | Reduz a janela, mas não garante ordem de commit e não resolve a publicação do Link Safety    |
| Sequence global do PostgreSQL / `bigserial`                          | Também é alocada fora da ordem de commit                                                     |
| Reinterpretar `last_read_at` como horário da leitura                 | Uma release antiga lê a coluna como fronteira (§6.3)                                         |
| Backfill da seq como evidência de receipt                            | Fabrica leitura histórica (§6.4)                                                             |
| Tratar `last_read_seq ≥ seq` como prova de exposição                 | Cumulativo ≠ exposição individual (§7.4)                                                     |
| Piso único `read_floor_seq` incondicional                            | Apaga recibos válidos e não credita histórico realmente visto (§8.3)                         |
| Derivar o receipt do acknowledgement                                 | Viola `DELIVERED != READ != ACKNOWLEDGED` (#820/#824)                                        |
| Broadcast com `user_id` do leitor                                    | Contorna a policy de lista nominal e expõe comportamento a todos os assinantes               |
| Contar receipts pela membership atual                                | O receipt regride quando alguém sai (#687 §20)                                               |
| `max()` sobre counts de respostas batch                              | Counts podem cair legitimamente, e respostas são snapshots não ordenáveis sem versão (§10.2) |
| Versão incrementada só no avanço de cursor                           | Outras transições mudam counts sem mudar a versão (§10.3)                                    |
| `int8multirange` na linha do cursor, para exposição                  | Cresce com a fragmentação e é regravado a cada escrita. Medido na #1364                      |
| Exigir "mesma linha, mesma request" para a exposição                 | Substituído por A-1 e A-2 (§4)                                                               |
| Fundir faixas de leitura através de lacunas, ou descartar faixas     | Credita sem evidência ou apaga recibos válidos (§8.4)                                        |
| Converter token legado em seq só pelo id                             | Omite ou duplica mensagens reordenadas (§6.6)                                                |

## 14. Decisões pendentes, lacunas e encaminhamentos

### 14.1 Decisões pendentes

"Responsável" é a subissue que decide, não um sinal de que a decisão foi tomada.

| Id  | Decisão                                                                                                                                                                                                | Tipo                   | Responsável                                                            | Bloqueia               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------- | ---------------------------------------------------------------------- | ---------------------- |
| D-1 | **Decidida em 30/12/2026:** exposição individual, em bitmap próprio e endpoint próprio (A-1, A-2, A-3, A-5, A-6). Mark-unread preserva. Mark-all, saltos e envio não contam. Coleta desligada          | Produto + arquitetura  | #1364, com #1226 (atribuída em 23/12/2026, §14.3.3); detecção na #1219 | #1224, #1227, #1228    |
| D-2 | **Decidida em 30/12/2026:** M4 sem histórico completo de períodos, exclusão, retenção e policy (A-4, A-7, A-8, A-9). Pendências (T-1), policy (T-4) e exclusão de conta (T-5) implementadas e inativas | Arquitetura + policy   | #1226 (com #883)                                                       | #1224, #1225           |
| D-3 | Posição da mensagem liberada pelo Link Safety: tail (a) ou posição original (b)                                                                                                                        | Produto                | #1221                                                                  | #1221                  |
| D-4 | Atribuição da seq por trigger ou pela aplicação                                                                                                                                                        | Arquitetura            | #1216                                                                  | #1216                  |
| D-5 | **Decidida em 30/12/2026.** Leituras anteriores ao corte ficam sem receipt (sub-reporte). Mensagem antiga exposta depois dele pode gerar receipt (A-5)                                                 | Produto                | #1216                                                                  | #1227                  |
| D-6 | Estratégia de versão e consistência dos snapshots batch e dos sinais (§10.3)                                                                                                                           | Arquitetura            | #1222, #1223, #1224                                                    | #1224                  |
| D-7 | **Decidida (H2):** colunas `read_seq` e `read_seq_advanced_at` (§6.2.1), com os mesmos nomes na API (#1218)                                                                                            | Arquitetura            | #1218                                                                  | #1227 (`Lido · 10:08`) |
| D-8 | Política de rollback semântico com ordens divergentes (§6.5.1), seeding de `read_seq`, recuo manual recorrente (§14.3.2) e gate operacional de ativação e backfill verificado                          | Arquitetura + operação | #1221, integralmente (atribuída em 23/12/2026, §14.3.3)                | #1221                  |
| D-9 | Política de tokens e paginação na troca de ordem (§6.6)                                                                                                                                                | Arquitetura            | #1221                                                                  | #1221                  |

### 14.2 Encaminhamentos por subissue

Registrados aqui, sem alterar issues remotas:

1. **#1216:** seq atribuída na visibilidade, contador e backfill de ordenação.
   Writers elegíveis usam o trigger (D-4) após a ativação explícita, que exige
   a drenagem de pendências legadas. Sem leitor, API, unread ou realtime.
2. **#1217 (H1):** só o cursor por seq em modo sombra e o horário do último
   avanço (D-7), com guardas independentes, e `404` quando o segundo statement
   perde a autorização (§6.2.1, §11). Não lê `read_seq`, não muda unread nem a
   API e mantém a aceitação da âncora própria (§7.2). O predicado de unread
   por seq, a inversão das caracterizações e a combinação de reivindicações
   passam à #1221 (item 6). Os limites abaixo continuam valendo para ela.
   Sobre a **combinação de reivindicações durante a transição**, sem
   prescrever união, interseção, precedência ou mecanismo de migração:
   - Qualquer combinação entre reivindicações legadas e baseadas em seq
     depende de D-8 (#1221), que define e valida a solução.
   - **A união não é segura.** Com o contraexemplo do §6.5.1, avançar até B
     por seq cobre {B}, mas o espelho legado ancorado em B cobre {A, B}. A união
     das duas cobre {A, B} e esconde A do unread **antes mesmo de qualquer
     rollback**. No sentido inverso, avançar até A por seq cobre {A, B}, e o
     prefixo legado em A cobre só {A}. As reivindicações não são
     semanticamente equivalentes.
   - **Escrita legada genuína ≠ espelho legado.** Uma escrita feita pela
     release antiga e o espelho que uma escrita por seq grava nas colunas
     legadas têm significados diferentes. Não se presume que as colunas legadas
     atuais (`last_read_at`, `cursor_created_at`, `cursor_message_id`) permitam
     distinguir essas origens.
   - A origem, a precedência e a interpretação de cada reivindicação são
     definidas e testadas na #1221.
   - **Invariante:** nenhuma mensagem não lida pode ser ocultada em silêncio
     por combinar fronteiras incompatíveis.
   - Compatibilidade estrutural (§6.5) não implica equivalência semântica.
   - A união que o contrato atual faz entre `last_read_at` e o cursor,
     ambos na ordem `(created_at, id)`, não se confunde com uma futura união
     entre ordens diferentes.
3. **#1218:** entregues os campos `read_seq` e `read_seq_advanced_at` na
   resposta, mantendo `last_read_message_id`, e a SEC-02. A resolução de
   `message_seq` pelo id autorizado já existe desde a #1217, então escrita por
   sequência enviada pelo cliente **não** é pendência. Origem da escrita e
   capability (D-1) passaram à #1364 (§14.3.3).
4. **#1219:** entregue só o que não depende de D-1: escritas interrompidas
   quando o acesso termina e testes da detecção existente (overscan, prepend,
   deep link e troca de conversa). O avanço continua cumulativo: não declara
   exposição individual e segue cobrindo as lacunas do §7.3. Contiguidade e
   linhas puladas continuam pendentes de D-1 (#1364).
5. **#1220:** entregues retry transitório com backoff, recuperação no reconnect e
   a maior posição pendente mantida entre reloads da mesma aba (`sessionStorage`,
   por usuário e workspace). Ela só é reenviada depois que a sidebar confirma
   identidade, acesso, capability e `unread_epoch`. Não sobrevive ao fechamento
   da aba nem ao fim da sessão, e mark-all não é persistido.
6. **#1221:** predicado definitivo de unread por seq e D-8 (integralmente,
   §14.3.3; limites do seeding e do recuo manual no §14.3.2),
   incluindo seeding explícito de `read_seq` sem fabricar evidência de
   exposição e o gate operacional de ativação e backfill verificado (o runtime
   não lê `activation_state()`); inversão das duas caracterizações quando a
   nova semântica estiver operacional; ordem e keyset por seq atrás de
   capability; política de tokens (D-9); FIRST_UNREAD como primeira elegível
   acima da fronteira, com seus testes (§6.6, §9.2). Implementado e inativo; o
   que falta aprovar e as pendências estão no §14.3.4.
7. **#1222/#1223:** a #1222 entregou o evento por usuário do próprio cursor e a
   invalidação sem identidade, coalescida por réplica e inativa (§10.4). Pendentes:
   ativá-la (D-1, D-2, D-5) e D-6. A #1223 entregou o consumo do cursor no web
   (§10.5). O resync dos counts no reconnect (§10.2) fica com a #1224, que cria a
   busca batch.
8. **#1224/#1225:** batch com teto; versão conforme D-6 (§10.3); índices
   conforme D-1/D-2; policy. A #1224 não consome `read_seq` como receipt
   antes de D-1, D-2 e D-5 e dos contratos da #1221 e da #1226 (H4).
9. **#1226:** policy, revogações, exclusão de conta, retenção e verificações reutilizáveis pela #1224 e
   pela #1225 existem, inativas. Falta divulgar o aviso. A coleta da #1364 não é ativada antes disso e da E7.
10. **#1231:** limite de taxa por réplica e os itens do §11.
11. Fora deste épico: o `COUNT` de unread em canais enormes nunca lidos (§12).

### 14.3 Resolução de D-1 e proposta para D-8

**D-1 foi decidida em 30/12/2026** (§14.3.1) e não está implementada. A parte de D-8
continua sendo proposta, sem aprovação. Em 23/12/2026 foi aprovado só quem responde por
cada decisão (§14.3.3).

#### 14.3.1 D-1: exposição individual

**Decisão vigente (30/12/2026):** A-1 a A-9, em
[`chat-read-exposure-1364.md`](../architecture/chat-read-exposure-1364.md). As faixas
`int8multirange` **não** foram adotadas. O restante desta seção registra a análise que levou à
decisão; onde divergir, vale o documento da #1364.

**`receipt_seq` isolado não basta.** A versão anterior desta proposta
recomendava a alternativa C (§7.6): um segundo número monotônico na linha. Ela
fica **rejeitada como representação suficiente de exposição individual**. Um
número só afirma "tudo até aqui", e a exposição não tem essa forma:

| Caso                                       | Por que um máximo falha                                                                                                                                                                                                                                            |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Lacuna de viewport                         | Com `receipt_seq = 40`, o leitor salta e vê 98–100. Gravar 100 credita 41–97 sem evidência. Exigir contiguidade mantém 40 e perde 98–100, que foram vistas                                                                                                         |
| Ordem temporal diferente de `message_seq`  | A timeline é percorrida em `(created_at, id)`. No contraexemplo do §6.5.1, A aparece antes de B, mas tem seq 2 e B tem seq 1. Ver só A grava 2 e credita B. Contiguidade na tela não é contiguidade em seq                                                         |
| Sem limite inferior                        | O número não diz onde a evidência começa. A primeira exposição na seq 500 credita 1–499, inclusive o que é anterior à entrada do leitor, a uma ausência (§8.3) ou ao corte de D-5                                                                                  |
| Deep link para mensagem anterior ao cursor | Com `read_seq = 100` por mark-all e `receipt_seq = 40`, abrir a 70 é exposição real. Gravar 70 credita 41–69; não gravar perde a 70. Além disso, nem o cursor legado nem `read_seq` avançam, e o `WHERE` atual do upsert (`L OR S`, §6.2.1) não escreveria a linha |

**Alternativa avaliada antes da #1364, não adotada: faixas descontínuas** (D no §7.6,
M4 no §8.3), como uma coluna `int8multirange` **na mesma linha** de
`chat.conversation_read_state`. A fonte de verdade continua única, sem tabela
mensagem × leitor.

**Condições da época,** ambas resolvidas em 30/12/2026:

1. **Produto** decide que "Lido" afirma exposição individual, e não leitura
   cumulativa. Se escolher a cumulativa (A), as faixas não são necessárias.
2. **D-2 (#1226)** é resolvida em conjunto: elegibilidade, períodos de
   membership, compactação e limites sob as I-1 a I-4 (§8.4).

**Regras** (mantidas pela decisão, com o horário definido em A-3)

| Operação                            | Proposta                                                                                                                                                 |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mark-all                            | Não gera receipt, mesmo com a conversa aberta                                                                                                            |
| Âncora cumulativa isolada           | Não gera receipt. `last_read_message_id` sem declaração de exposição move só a leitura cumulativa                                                        |
| Mensagem própria                    | Pode ser âncora cumulativa, como hoje (§7.2), mas não gera receipt                                                                                       |
| Responder ou enviar mensagem        | Não gera receipt automaticamente                                                                                                                         |
| `ACKNOWLEDGED`                      | Continua independente: não gera receipt nem é gerado por ele                                                                                             |
| Backfill e seeding                  | Nunca fabricam evidência                                                                                                                                 |
| Horário individual (`Lido · 10:08`) | Minuto do primeiro registro, só em DM direta (A-3). O bitmap não guarda horário, e `read_seq_advanced_at` é do cursor cumulativo (§6.2.1)                |
| Protocolo                           | O cliente declara os ids expostos e o servidor resolve a seq de cada um. Informar só os extremos creditaria o que está entre eles                        |
| Capability                          | Desligada por padrão e anunciada só quando todos os slots que podem receber tráfego, inclusive o alvo de rollback, forem #1218+ e aceitarem a declaração |

A capability não pode contar com a recusa do pod antigo. Um pod anterior à #1218
só responde `400` a um campo novo se o corpo chegar com tamanho conhecido. Sem
isso, ignora o corpo, faz mark-all e responde `200` (SEC-02; contrato da API,
seção _Unknown body length and pods before #1218_).

**O que faltava validar** (respondido na #1364)

- **Fragmentação.** Faixas de inteiros adjacentes se fundem sem creditar nada
  (`[1,41)` e `[41,51)` viram `[1,51)`). Tudo o que não gera receipt, porém, abre
  uma lacuna: mensagens próprias intercaladas, tombstones e números não usados
  por um retry (§6.2). Uma conversa alternada tende a uma faixa por mensagem
  alheia, mesmo lida por inteiro. Tratar essas posições como neutras reduz a
  fragmentação, mas precisa de regra própria sob a I-2.
- **Armazenamento.** Medido com `pg_column_size` em PG 16.10 e 18.6, sem
  compressão: 29 bytes para 1 faixa, 2.112 para 100, 21.008 para 1.000. Cada
  avanço regrava o valor inteiro, e por volta de 100 faixas a linha já passa do
  limiar padrão do TOAST. Nenhum limite foi demonstrado, e o que fazer ao
  atingi-lo é parte de D-2.
- **Consulta.** Contar quem tem `faixas @> seq` pede índice GiST combinado com a
  conversa. O custo dele na escrita e na #1224 não foi medido.
- **Limites da request:** quantidade de ids por escrita e taxa.

**Questão de Produto em aberto: marcar como não lida.** Se uma mensagem já é
"Lido" para o remetente e o leitor a marca como não lida, o "Lido" permanece ou é
retirado? A #1316 só mudou o estado privado do leitor, e nada hoje responde a
isso. Pontos a considerar, sem escolha:

- a exposição de fato ocorreu, e o "não lida" costuma ser um lembrete pessoal;
- retirar o "Lido" revelaria ao remetente um ato privado do leitor;
- mantê-lo faz o "Lido" do remetente e o "não lida" do leitor coexistirem;
- `read_seq` não recua nessa operação, mas isso é regra do cursor cumulativo e não
  responde à pergunta.

A resposta entra no contrato de D-1. **Respondida em 30/12/2026:** o "Lido"
permanece.

**Validação feita na #1364** (§§4 e 6 do documento). As faixas são exatas, mas não têm limite
de recursos, e o GiST não filtra leitores. Por isso foi aprovado o bitmap por bloco.

- **Critérios de aceite da implementação:** nenhuma linha da tabela de regras gera
  receipt onde ela diz que não; cada um dos quatro casos acima tem teste; deep
  link anterior ao cursor é registrado sem mover o cursor; concorrência preserva
  a união das exposições; mistura de versões não fabrica nem perde evidência em
  silêncio.

#### 14.3.2 D-8: da ordem legada para a sequência

**Já resolvido: a origem da sequência.** Desde a #1217, `markReadQuery` resolve a
`message_seq` a partir do id autorizado, no mesmo statement que autoriza e
grava. A API não aceita sequência enviada pelo cliente: um campo desse tipo é
desconhecido e recebe `400`. Escrita por sequência do cliente **deixa de ser
pendência da #1218**. O que resta de D-8 é a mudança do predicado de unread,
atribuída integralmente à #1221 (§14.3.3). O conteúdo abaixo é proposta:

| Ponto                     | Proposta para a #1221                                                                                                                                                                                                      |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Predicado de unread       | Por `message_seq`, mantendo elegibilidade e exclusões do §9.2. `message_seq` nula precisa contar como não lida ou impedir a ativação                                                                                       |
| Seeding                   | Conservador: nunca oculta uma mensagem que o legado considera não lida. Limites abaixo                                                                                                                                     |
| Cursor sombra à frente    | Definir o tratamento de linhas em que `read_seq` já cobre mensagens não lidas no legado (item 1 abaixo). Com a #1316, não é resíduo da transição: volta a ocorrer a cada recuo manual                                      |
| Recuo manual (#1316)      | Definir como `/unread` recua o unread na ordem por sequência depois do cutover. `read_seq`, monotônico e já exposto, não representa esse recuo sozinho. Representação e armazenamento não escolhidos                       |
| Compatibilidade de ordens | Escrita dupla enquanto puder existir pod anterior. Nenhuma união entre a ordem temporal e a por seq (§14.2, item 2)                                                                                                        |
| D-3 e D-9                 | Ordem da timeline, tokens e paginação decididos antes do cutover                                                                                                                                                           |
| Gate                      | Sequência ativa, backfill verificado, zero `message_seq` nula e seeding concluído depois do último pod que não grava `read_seq`                                                                                            |
| Capability operacional    | Desligada por padrão e independente do deploy                                                                                                                                                                              |
| Piso de rollback          | Antes do cutover, #1217+: um pod anterior deixa `read_seq` para trás e exige novo seeding. Depois, a release da #1221. O down da 000080 fica proibido. O piso da SEC-02 é separado e mais alto: #1218 (runbook, seção 16g) |
| Cutover                   | Divergência entre os dois predicados medida por conversa e leitor, e aprovação explícita de uma pessoa nomeada. Desligar a chave depois **pode ocultar não lidas** (§6.5.1) e exige a mesma medição                        |

**Avaliação do seeding conservador (não implementado).** Para uma linha com
reivindicação legada, seja U o conjunto de mensagens elegíveis que o legado
considera não lidas, num único snapshot. O candidato é `min(message_seq de U) − 1`
ou, com U vazio, a maior `message_seq` da conversa. Se toda mensagem de U tem
sequência, nenhuma fica em `seq ≤ candidato`, logo nenhuma é ocultada pelo
candidato. Uma simulação descartável com 200 mil conversas aleatórias de até 7
mensagens não achou contraexemplo. Usar a seq da mensagem do cursor legado, em
vez do mínimo, ocultou não lidas em 29% delas. Casos extremos:

1. **O cursor sombra já passou do candidato.** No §6.5.1, ler até A deixa
   `read_seq = 2`, que cobre B, ainda não lida no legado; o candidato é 0.
   `GREATEST(read_seq, candidato)` **ocultaria B**. Reduzir `read_seq` quebra a
   monotonicidade e o valor que a API já devolve (#1218). As saídas são uma
   reivindicação separada para unread, uma redução única e aprovada com a chave
   desligada, ou bloquear a linha. Nenhuma está escolhida. A redução única só
   trata as linhas existentes: depois do cutover, cada `POST …/unread` sobre
   mensagens já cobertas recria o caso, então ela não basta sozinha. E
   `GREATEST` ocultaria justamente o que a pessoa marcou como não lido.
2. **Sequência nula em U.** `min()` ignora nulos e `NULL > read_seq` nunca é
   verdadeiro: a mensagem sumiria do unread. Backfill parcial precisa impedir o
   seeding da conversa.
3. **Lidas que reaparecem.** Com ordens divergentes, o candidato fica abaixo de
   mensagens já lidas, que voltam a contar. É o lado seguro, mas visível ao
   usuário: precisa ser medido e aprovado.
4. **Valor sem mensagem.** O candidato pode ser 0, negativo ou uma lacuna. É uma
   fronteira, não a posição de uma mensagem.
5. **Sem reivindicação legada ou conversa vazia.** `read_seq` fica nulo, e nulo
   significa "nada lido".
6. **Fronteira legada no futuro** (relógio adiantado). O legado esconderia
   mensagens ainda não criadas; o candidato não as cobre. O unread cresce, do lado
   seguro.
7. **Commit tardio já oculto no legado.** Continua oculto: o seeding preserva o
   legado, não corrige o §6.1 retroativamente.
8. **Concorrência.** O cálculo e a escrita precisam do lock da linha e de
   reavaliação. Um pod que só grava o legado depois do seeding deixa `read_seq`
   atrasado, por isso a exigência do gate.
9. **Leitor sem acesso atual.** A linha sobrevive à saída (§8.1). Sem seeding, a
   reentrada mostraria tudo como não lido.
10. **Custo.** Proporcional às mensagens examinadas por linha. Precisa de lotes,
    checkpoint e medição (#1232).

**`read_seq_advanced_at` no seeding não é exposição.** O CHECK de par obriga a
preencher o instante junto com `read_seq`. Preenchido pelo seeding, ele é o
horário da operação: nem exposição individual, nem mesmo uma leitura. Como a
linha não guarda a origem, a #1221 decide se precisa distinguir valores semeados,
e nenhum consumidor pode exibi-lo como horário de leitura.

- **Responsáveis propostos:** Arquitetura e chat-service definem predicado e
  seeding; Operação é dona do gate, da janela e do runbook; uma pessoa nomeada
  aprova o cutover e a degradação do rollback.
- **Dependências:** ativação e backfill da #1216, D-3 e D-9. Não depende de D-1,
  desde que o seeding nunca alimente receipts.
- **Critérios de aceite propostos:** as duas caracterizações do §6.1 invertidas;
  contraexemplo A/B nos dois sentidos, com cutover e volta; casos 1 a 10
  cobertos; o gate recusa backfill incompleto ou slot antigo; ensaio de rollback
  com a divergência registrada.

#### 14.3.3 Transferência aprovada e encerramento da #1218

Aprovada em 23/12/2026 e registrada nas issues. A transferência atribui a
responsabilidade; não aprova modelo, armazenamento nem predicado.

| Item                             | Responsável (aprovado)              | O que continua sem decisão                                                                                                                                                   |
| -------------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D-1                              | #1364, coordenada com a #1226 (D-2) | Nada em D-1, decidida em 30/12/2026 (§14.3.1). Falta a implementação. `receipt_seq` isolado e `int8multirange` não foram adotados                                            |
| D-8                              | #1221, integralmente                | Predicado, seeding, recuo manual, gate, capability e cutover (§14.3.2)                                                                                                       |
| Timeout de leitura HTTP (SR-004) | #1365                               | O prazo. O chat-service define `ReadHeaderTimeout`, mas não um prazo para o corpo, que a #1218 passou a ler em todo caso. Risco preexistente, não bloqueia a entrega parcial |

A #1224 e os demais usos de receipts continuam bloqueados: D-1, D-2 e D-5 estão
decididas, mas faltam a implementação da #1364, os contratos da #1221 e da #1226 (H4) e, para
a #1224, D-6.

A #1218 **não está concluída**: segue aberta até o merge, a validação em
`nchat-dev` e a confirmação das transferências.

#### 14.3.4 D-3, D-8 e D-9: proposta implementada na #1221 (não aprovada, inativa)

**Representação (D-8).** `chat.conversation_read_state.unread_seq BIGINT NULL`
(000084): nenhuma mensagem da conversa com `message_seq` menor ou igual a ela é
não lida para aquele leitor. É uma fronteira, não um cursor cumulativo. Fica na
mesma linha e é gravada no mesmo statement das reivindicações legadas.

| Invariante                                          | Como é mantida                                                                                                                                                                         |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read_seq` nunca recua e não decide unread          | `/unread` e o seeding não a tocam. O predicado não a lê                                                                                                                                |
| Só um recuo manual reduz a fronteira                | `/unread` grava o valor e soma 1 em `unread_epoch`. Uma leitura só a avança, sob a mesma guarda de época, e não vale se foi calculada antes de um recuo                                |
| Uma leitura não cobre o que a ordem dela não viu    | A escrita declara `read_order: "message_seq"`. Sem isso, ou com a capability desligada, a fronteira para logo abaixo da primeira elegível de seq menor que está depois da posição lida |
| Nenhum `GREATEST` nem união entre as duas ordens    | A capability escolhe **um** predicado: o legado ou o por seq                                                                                                                           |
| Nula significa "nada lido"                          | A linha conta tudo como não lido. O gate recusa a ativação com linha não semeada                                                                                                       |
| `message_seq` nula nunca some do unread em silêncio | O predicado e a listagem por seq não a veriam, então o gate bloqueia a ativação enquanto existir alguma                                                                                |

Alternativas descartadas: reduzir `read_seq` quebra o contrato da #1218; guardar o
recuo em outra tabela cria uma segunda fonte de verdade; traduzir o cursor legado
em seq a cada leitura traz de volta o §6.5.1.

As colunas legadas continuam gravadas como antes nos dois modos. Depois da
ativação elas cobrem mais do que a fronteira (um commit tardio não lido fica
abaixo delas), e por isso **desligar a capability pode ocultar não lidas**.

**Seeding.** `scripts/db/seed-unread-seq.sh` aplica o candidato do §14.3.2 em
lotes, um por transação. O lote bloqueia as linhas, guarda as chaves delas e só
calcula e grava essas, num snapshot posterior ao lock. Só estabelece ou reduz a
fronteira, então repetir ou retomar é seguro. Cada lote recusa rodar com a
capability aberta: pelo registro da abertura no próprio banco, que usa a mesma
trava do lote, ou por um chat-service conectado que a tenha carregado (o
`application_name` da conexão diz qual predicado o processo usa).

| Caso do §14.3.2                   | Tratamento                                                                                                        |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 1. Cursor sombra à frente         | `read_seq` não entra no cálculo e não muda                                                                        |
| 2. Sequência nula em U            | A linha não é semeada, é contada como bloqueada e o script termina com erro                                       |
| 3. Lidas que reaparecem           | Aceito como lado seguro; o verificador as conta antes da ativação                                                 |
| 4. Zero, negativo ou lacuna       | Válidos: a fronteira não precisa ser a posição de uma mensagem                                                    |
| 5. Conversa vazia ou sem linha    | Vazia: 0. Sem linha: nada a semear, e a ausência já significa "nada lido"                                         |
| 6. Fronteira legada no futuro     | Não é herdada: mensagens novas contam                                                                             |
| 7. Commit tardio já oculto        | Continua oculto, exceto se houver uma não lida de seq menor                                                       |
| 8. Concorrência com read e unread | Lock e snapshot por lote. Um pod anterior à #1221 invalida o resultado, por isso o gate exige que não reste algum |
| 9. Leitor sem acesso atual        | Semeado como os demais; o acesso é avaliado na leitura                                                            |
| 10. Custo                         | Lotes de até 9.999 linhas. Ensaio local: 5.702 linhas em cerca de 5 s. Volume real não medido (#1232)             |

O seeding não grava instante algum e não toca `read_seq_advanced_at`: não existe
horário de leitura a confundir com o dele.

**Ordem (D-3).** Opção (a), sob a mesma capability do predicado. Uma chave só,
porque as duas metades separadas criam o caso (b) do §6.7.

**Tokens e paginação (D-9).**

| Item                          | Proposta implementada                                                                                                        |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Versionamento                 | O token leva a ordem: `instante\|uuid` (legada) ou `seq\|n`. Nada é convertido                                               |
| Tokens anteriores ao corte    | Continuam na ordem em que começaram, com a capability ligada ou desligada                                                    |
| Janela já carregada           | Mantém a ordem dela. O catch-up do reconnect relê e, se a ordem mudou, substitui a janela e o token                          |
| Versões mistas e rollback     | Um pod anterior à #1221 recusa `seq\|n` com `400`, e o cliente recomeça pela página mais nova. Um token legado vale em todos |
| Chegada em tempo real         | O evento leva `message_seq`. Sem ela, numa janela por seq, o cliente relê a mensagem                                         |
| Deep link e mensagens antigas | Sem mudança: o deep link pagina a mesma listagem até a mensagem                                                              |
| Contexto e viewport           | A âncora salva é um id e vale nas duas ordens. Na substituição da janela, a posição pode mudar                               |
| Posição pendente (#1220)      | Guarda a ordem em que foi lida. Uma legada é enviada como legada: a fronteira para antes do que ela não cobriu               |

**Gate.** `scripts/deploy/nchat-prod/message-seq-unread.sh`, runbook, seção 16h:
referência da aprovação, nenhum pod anterior à #1221 e
`scripts/db/verify-unread-seq.sql`, que roda como dono das migrations. O runtime
não ganhou acesso a `activation_state()`. Fechar exige aprovação própria e uma
medição concluída: divergência medida não impede, medição que falhou impede.

**Piso de rollback.** Antes da ativação: #1218 (SEC-02). Voltar para antes da
#1221 depois do seeding deixa a fronteira para trás (e um `/unread` antigo não a
reduz), então o seeding precisa ser repetido. Depois da primeira ativação: a
release da #1221, imposta por `cutover.sh` e `rollback.sh`. O down da 000084
recusa rodar se a capability já foi aberta, se há um chat-service da #1221 ou
posterior conectado, ou enquanto `unread_seq` tiver valores.

**Pendências antes de ativar:**

- aprovação de D-3 por Produto e de D-8 e D-9 por Arquitetura e Operação;
- `alreadyReadProjection`, na notification-service, ainda suprime alertas pelas
  reivindicações legadas. Uma mensagem publicada fora de ordem pode contar no
  badge e não gerar alerta. É outro serviço e precisa de issue própria;
- DR-I-001 vale também para a fronteira: `/unread` a partir de uma mensagem à
  frente a avança, como no legado (#1373);
- busca de FIRST_UNREAD limitada a `MAX_BOUNDARY_SEARCH_PAGES` (10) páginas: além
  delas, a conversa abre na mais antiga carregada e não na primeira não lida, que
  o servidor informa exata em `first_unread_seq`. Aceitar esse limite ou
  corrigi-lo é decisão anterior à ativação;
- fechar a capability sem conseguir medir a divergência não tem exceção de
  emergência aprovada. Arquitetura e Operação decidem se deve haver uma;
- custo da contagem e da medição de divergência com volume real (#1232).

### 14.4 Marcar como não lida: bloqueadores de produção e riscos herdados

A revisão da integração com a #1316 (24/12/2026) encontrou o que segue em código
que já estava em `develop`. A #1218 documenta e não corrige. **É comportamento
observado, não decisão de Produto.** Os itens DR-I-001 e DR-I-002 não bloqueiam o
merge da #1218, mas **bloqueiam produção**. Nenhum dos quatro tem issue própria
registrada aqui.

| Achado   | Comportamento atual                                                                                                                                                                                                               | Classificação                                                                    |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| DR-I-001 | `markUnreadQuery` grava a posição sem compará-la. Escolher uma mensagem à frente do cursor o **avança** e oculta não lidas: com o cursor em 2 e 9 mensagens, `/unread` a partir da 7 deixa 3 não lidas, e 3 a 6 contam como lidas | **Bloqueia produção.** Produto decide entre posição exata e só recuo             |
| DR-I-002 | O cliente acha FIRST_UNREAD contando `unread_count` elegíveis a partir do fim (`openPosition.ts`, `fromFirstUnread`), e o servidor limita a contagem a 100. Acima disso, as mais antigas ficam acima de "Novas mensagens"         | **Bloqueia produção.** Correção no cliente ou no contrato, fora da #1218         |
| SR-I-002 | `/unread` não é idempotente nem aceita época esperada. Repetido ou atrasado, incrementa a época, desfaz uma leitura mais nova ou, pela DR-I-001, oculta não lidas                                                                 | Limitação do contrato. Produto e Arquitetura decidem                             |
| DR-I-006 | Depois de rollback para um pod sem `unread_epoch`, uma aba aberta com época maior que 0 lê a ausência como época 0 e descarta as respostas: o contador congela                                                                    | Risco operacional. Mitigação temporária: recarregar as abas (runbook, seção 16g) |

O comentário da migration 000081 diz que o recuo nunca oculta não lidas ("never
hiding unread messages"). Isso só vale quando a mensagem escolhida não está à
frente do cursor. O arquivo não é editado porque `migrate.sh` guarda o SHA-256 de
cada migration; vale esta seção.

## 15. Evidências e estratégia de testes

Executado localmente em 2026-12-01, HEAD `5d0b7b48`, PostgreSQL 16 descartável.

| Evidência                                                                                                                                                       | Resultado                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `go test ./internal/storage -run '^TestConversationReadStatePostgreSQL_'`                                                                                       | 19/19 PASS, incluindo as duas caracterizações                                                                               |
| As duas caracterizações com `-count=10`                                                                                                                         | PASS em todas as execuções. Determinísticas: transações explícitas, sem sleep                                               |
| Mutação: caracterização do Link Safety sem a chamada de publicação                                                                                              | FAIL esperado (`unread = 7, want 8 — the message was not published`), o que prova que o teste não passa sem publicação real |
| `go test ./internal/{storage,http,service} -run 'ReadState\|MarkRead\|Sidebar\|Acknowledg'`                                                                     | PASS                                                                                                                        |
| Vitest: cursor, writer, sidebar, visibilidade, navegação, virtualização (14 arquivos, 590 testes) e componentes que tocam read state (10 arquivos, 1366 testes) | PASS (execução da primeira entrega; o código web não mudou desde então)                                                     |
| Playwright `read-cursor.spec.ts` + `scroll-navigation.spec.ts`                                                                                                  | **Instável, não aprovado integralmente.** Resultados por execução no §15.2. Causa não determinada                           |

### 15.1 O que as caracterizações provam

Cada teste:

1. prova que a mensagem estava **invisível ao leitor** quando o cursor passou,
   porque a regra de visibilidade do próprio `MarkRead` a recusa com
   `ErrNotFound`;
2. avança o cursor do leitor para uma mensagem posterior;
3. prova a **transição**:
   - Link Safety: `ResolveDecidedMessages` real com `Published == 1`,
     `Blocked == 0` e status `active`;
   - commit tardio: o commit da transação lenta, com `RowsAffected == 1` nos
     inserts;
4. prova que ela ficou **visível a leitores**: o unread de um membro que nada
   leu cresce exatamente 1;
5. prova a ordem `(created_at, id)` da mensagem atrasada antes da posterior;
6. só então fixa o comportamento atual: unread do leitor = 0.

**Limites declarados:** no caso do Link Safety, a linha retida e a associação
`message_link_scans` são semeadas por SQL, como `CreateMessage` as grava,
porque `CreateMessage` faz join com `files.attachments` e o schema chat-only
desta família não tem essa tabela
(`link_scan_postgres_setup_test.go`). A chamada de rede ao scanner não é
exercitada. O veredito passa pela store e a publicação é o UPDATE `promoted` de
produção (`link_scan_store.go:948`). O teste **não** executa o fluxo completo de
envio.

### 15.2 Instabilidade web relatada

`read-cursor.spec.ts` + `scroll-navigation.spec.ts`, 20 casos:

| Execução                          | Responsável          | Workers / retries | Resultado       |
| --------------------------------- | -------------------- | ----------------- | --------------- |
| Primeira entrega, paralela padrão | Autor (local)        | padrão / padrão   | 11/20: 9 falhas |
| Primeira entrega                  | Autor (local)        | 1 / padrão        | 20/20           |
| Primeira revisão                  | Revisão independente | 1 / 0             | 16/20           |
| Reexecução isolada das 4 falhas   | Revisão independente | 1 / 0             | 4/4             |
| Segunda revisão                   | Revisão independente | 1 / 0             | 18/20           |

Falhas recorrentes nas execuções independentes: o prepend e o FIRST_UNREAD
de canal.

- **Correção:** a versão anterior deste ADR dizia que as falhas somem com
  `--workers=1`. Isso é falso: houve falhas com um worker e zero retries.
- A **causa raiz continua não determinada**. Não se atribui causalidade à
  carga nem ao dev server frio, porque não há evidência para isso.
- Segundo a revisão independente, o código web e os insumos de runtime do E2E
  são idênticos ao `develop`. O delta desta issue contém só Markdown e um
  arquivo `_test.go`, que não entra no binário do chat-service nem no bundle
  web.
- O Playwright **não** está aprovado integralmente. A suíte web não é
  corrigida nesta issue, e nenhum retry, timeout ou configuração foi alterado.
- A instabilidade de Vitest citada pelo review não se reproduziu localmente.

### 15.3 A criar nas subissues

A #1221 criou os seus em `conversation_unread_seq_postgres_test.go`: o
contraexemplo A/B com ida e volta, recuos repetidos, seeding, gate e tokens. As
duas caracterizações do §15.1 **não** foram invertidas: descrevem o modo legado,
que segue ativo. A nova expectativa é a do modo por seq.

- "pulou sem ver", mark-all e âncora própria conforme D-1 (#1364, #1219);
- revogação concorrente além do store (#1231). A #1217 cobre o store: antes
  da escrita e entre os statements, em canal privado, DM e workspace;
- saída e reentrada com o cenário do §8.3 (#1226);
- realtime duplicado, atrasado, fora de ordem e multi-tab sem reload: criados na
  #1223 (`sidebarReadState.test.ts`, `useChatSidebar.test.tsx` e
  `read-cursor.spec.ts`, este com o servidor simulado);
- respostas batch fora de ordem e snapshots com mesma versão após deleção ou
  mudança de membership (D-6, #1222–#1224);
- benchmark de counts com centenas de leitores e do contador de seq (#1224/#1232);
- read independente de ack em E2E (#1231).
