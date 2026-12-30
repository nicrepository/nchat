# Chat-service: detalhes do canal (issue #435)

Projecao somente leitura de um canal, usada pelo painel lateral **Detalhes do
canal** na area de conversa.

> Grupos ad-hoc tem contrato proprio, em
> [chat-group-details.md](./chat-group-details.md). Um grupo nao e um canal e
> nao deve ser consultado por esta rota.

## Contrato

| Metodo | Rota publica                             | Descricao         |
| ------ | ---------------------------------------- | ----------------- |
| GET    | `/api/chat/channels/{channelID}/details` | detalhes do canal |

Exige `Authorization: Bearer <access-token>` e sessao ativa, como as demais
rotas de `/api/chat`. O workspace nao aparece na rota: e resolvido no servidor a
partir da sessao, exatamente como nas rotas de mensagens, DMs e categorias.

A rota compartilha o orcamento de leitura (`msgListRateLimit`, 30/min por
usuario), porque o painel refaz a consulta a cada troca de canal.

### Resposta `200`

```json
{
  "data": {
    "id": "11111111-1111-4111-8111-111111111111",
    "slug": "infraestrutura",
    "display_name": "Infraestrutura",
    "type": "private",
    "description": "Infraestrutura, processos internos e operacoes.",
    "creator_display_name": "Alvaro Neto",
    "created_at": "2024-01-12T09:30:00Z",
    "member_count": 12,
    "online_member_count": 5,
    "can_add_members": true,
    "can_manage_members": false,
    "can_remove_members": false,
    "online_members": [
      {
        "user_id": "22222222-2222-4222-8222-222222222222",
        "display_name": "Alvaro Neto",
        "avatar_url": "/media/avatars/alvaro.png",
        "role": "moderator",
        "presence": "online"
      }
    ]
  }
}
```

Campos:

- `type` e o valor de dominio `chat.channels.type` (`public` | `private`). O
  cliente nunca deve inferir visibilidade pelo nome do canal.
- `description` e `chat.channels.description` (issue #894). **Omitido** quando a
  coluna e NULL ou vazia -- ausencia e o contrato para "nao ha descricao", e um
  canal criado antes da migration 000053 nunca tem uma. Texto simples: nao existe
  formato rich-text para metadado de conversa neste dominio, o valor e
  serializado como esta armazenado e o cliente o renderiza como text node.
- `creator_display_name` e o nome de apresentacao de `chat.channels.created_by`,
  resolvido no servidor (issue #894). **Omitido** quando nao ha identidade
  historicamente confiavel: `created_by` NULL, conta apagada ou desativada, ou
  quem criou o canal nao e mais membro ativo deste workspace. O cliente mostra um
  estado neutro nesse caso.
- `created_at` e RFC3339 em UTC, e vem do agregado -- nunca da primeira mensagem,
  da membership ou do relogio do cliente.
- `can_add_members` e `true` para todo chamador que pode ler o canal; e a unica
  capability que controla a exibicao do picker de adicao no frontend.
- `can_manage_members` e `can_remove_members` continuam capacidades
  administrativas independentes. O cliente nunca deriva uma da outra.

As tres grandezas de membros respondem perguntas diferentes e **nenhuma deriva
da outra**:

- `member_count` -- todos os membros ativos do canal, online ou nao. E o tamanho
  do canal e nao muda quando alguem desconecta.
- `online_member_count` -- quantos desses estao online agora. Pode ser **maior**
  que `online_members.length` quando ha mais gente online do que a previa cabe.
- `online_members` -- a previa em si, limitada a `domain.MaxChannelDetailsMembers`
  (30, constante do servidor; o cliente nao escolhe o limite).

**Nunca** use `online_members.length` como nenhuma das duas contagens.

A lista se chama `online_members`, e nao `members`, porque nao e um roster: ela
e filtrada por presenca **antes** do limite (ver "Consultas"), entao um membro
offline nunca ocupa uma vaga da previa e um membro online nunca perde a vaga
para um offline. Um cliente que precise da lista completa de membros do canal
precisa de um contrato proprio -- este nao serve para isso.

> **`member_count` conta `chat.channel_members`, nao quem alcanca o canal.**
> Num canal publico as duas populacoes nao coincidem: todo papel que
> `domain.CanReachPublicChannels` admite le o canal sem linha nenhuma em
> `chat.channel_members`, e a criacao de canal publico nao escreve essa linha
> nem para o criador. Um canal publico recem-criado responde `member_count: 0`
> enquanto owner/admin/moderator/member ativos o alcancam implicitamente.
> Guest nao ganha acesso por `workspace_members` apenas: precisa de
> `channel_members` explicita. Canais privados exigem essa membership para
> todos os papeis. Workspace desabilitado ou membership de workspace inativa
> continuam bloqueando acesso. O diagnostico completo, a matriz por
> superficie e a decisao pendente estao em
> [chat-membership-contracts.md](../architecture/chat-membership-contracts.md)
> (issue #881; o fix pertence a #883). Na fixture, canal privado com membro explicito e `#geral` apos sync
> alinham acesso e membership persistida; antes do sync, `#geral` tambem pode
> ter leitores implicitos sem linha. `online_members` continua sendo previa
> de presenca, nunca roster.

Campos de cada entrada:

- `role` e o papel no canal (`member` | `moderator`) -- o unico atributo
  complementar que o dominio tem. Nao existe cargo/area em `auth.users`.
- `avatar_url` e omitido quando ausente.
- `presence` e sempre `online`: toda entrada de `online_members` esta online por
  construcao. O campo e enviado assim mesmo para que o cliente possa **verificar**
  a afirmacao em vez de deduzi-la do nome da lista.

Campos deliberadamente ausentes de `members[]`: e-mail, papel no workspace, data
de entrada, `auth_source` e qualquer outro atributo de perfil. Um painel de
detalhes nao e uma exportacao de diretorio.

### Descricao e criador (issue #894)

`chat.channels.description` existe desde a migration 000053: coluna `TEXT`
nullable, sem backfill, com CHECK de
`domain.MaxConversationDescriptionCodePoints` (500) code points, validado em 000054. Ausencia historica continua valida e e o estado normal de todo canal
criado antes dela.

**Nao existe rota de escrita de descricao nesta entrega.** A issue #894
implementa persistencia, leitura e apresentacao; a mutation de edicao pertence a
uma issue propria. Nao ha, portanto, autorizacao nova a documentar: a leitura
destes dois campos usa exatamente a autorizacao do `GET .../details` descrita
acima, e um chamador que recebe `404` nao aprende nem que o canal existe, nem que
ele tem descricao.

O criador e resolvido **na mesma consulta** que le a descricao, por LEFT JOIN em
`chat.workspace_members` + `auth.users`, com o mesmo
`COALESCE(full_name, display_name)` que o resto do dominio usa para nome visivel.
Nao existe rota `/creator`, nao ha busca de perfil depois do details e nao ha
consulta por campo: o painel continua fazendo **uma** requisicao HTTP, e o
handler passou de duas para tres consultas SQL, todas de custo constante e
nenhuma por membro.

**O UUID do criador nao e serializado.** Nada neste painel navega para ele, e um
campo que so existe para ser enviado e como um UUID acaba na tela no lugar do
nome que faltou. `creator_display_name` ausente significa ausente, e o cliente
renderiza estado neutro -- nunca um id, nunca um prefixo de id, nunca e-mail ou
slug.

`member_count` continua sendo a unica fonte da contagem exibida no bloco
`SOBRE`, com a mesma definicao (e a mesma divergencia conhecida) descrita acima:
a #894 **consome** a autoridade de membership, nao a redefine. O fix pertence a
issue #883.

### Presenca

A presenca vem do `PresenceTracker` que o hub WebSocket ja alimenta no mesmo
processo. O handler pede o conjunto de usuarios online do workspace em **uma
unica chamada em lote** (`OnlineUserIDs`) e o repassa a consulta como filtro --
nunca pergunta por membro, o que geraria N consultas ou, pior, filtragem depois
do limite.

Somente `PresenceOnline` conta. `PresenceAway` e um estado distinto por
definicao do dominio (`internal/ws/presence.go`: conexao ativa porem inativa
alem do timeout) e **nao** e tratado como online; `PresenceOffline` nao tem
entrada alguma no tracker. Nada e derivado de `last_seen` ou de atividade
indireta.

E estado **por instancia**: o tracker so conhece as conexoes do proprio processo
(`hub.go`, `h.presence.Connect`). Esta rota nao consulta o
`ws.PresenceDirectory`, que e a resposta cluster-wide.

Em deployment de instancia unica isso e exato -- `infra/k8s/base`, os overlays
`k3s-dev`, `k3s-staging` e `nchat-dev-server` rodam chat-service com
`replicas: 1`. **Producao nao e instancia unica**:
`infra/k8s/overlays/k3s-prod/slots/workloads/runtime-patch.yaml` define
`replicas: 2` por slot, entao la a previa e a contagem online **sub**-reportam.
Sub-reportar e sempre a direcao segura -- nunca super-reporta -- mas a
divergencia e real e esta registrada em
[chat-membership-contracts.md](../architecture/chat-membership-contracts.md)
(causa raiz R5, owner: issue #886).

Sem o tracker conectado, a previa volta vazia: ausencia de presenca nunca e lida
como "online".

### Erros

| Status | Codigo                | Quando                                                                                                                                  |
| ------ | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `bad_request`         | `channelID` nao e UUID valido                                                                                                           |
| 401    | `unauthorized`        | token ausente/invalido ou sessao inativa                                                                                                |
| 404    | `not_found`           | canal inexistente, arquivado, privado sem participacao, ou de outro workspace; tambem quando o chamador nao e membro ativo do workspace |
| 429    | `rate_limited`        | orcamento de leitura excedido                                                                                                           |
| 503    | `service_unavailable` | handler nao conectado                                                                                                                   |

Todos os casos de "nao pode ver" colapsam no mesmo `404`, entao a rota nao pode
ser usada para descobrir quais UUIDs de canal existem. A autorizacao e resolvida
**antes** de qualquer leitura de membros: um chamador negado nunca alcanca a
lista de participantes.

## Consultas

Tres, nesta ordem:

1. `GetVisibleChannelByID` -- o mesmo predicado de visibilidade usado pelo resto
   da superficie de canais (workspace ativo, participacao ativa no workspace,
   canal ativo, publico ou com `channel_members`).
2. `ListOnlineChannelMemberProfiles` -- as duas contagens + a previa limitada, em
   uma unica consulta.
3. `GetChannelAbout` -- descricao + nome do criador, em uma unica consulta,
   depois do gate. O filtro `workspace_id` ali e isolamento em profundidade, nao
   a permissao: quem decide o acesso e a etapa 1.

A ordem dentro dessa consulta e o ponto do contrato:

```text
active_members  -> membros ativos do canal (predicado unico)
online_members  -> active_members INTERSECT snapshot de presenca   <- filtro
page            -> online_members ORDER BY lower(display_name), user_id LIMIT 30
```

O filtro de presenca esta na CTE `online_members`, portanto roda **antes** de
`ORDER BY` e `LIMIT`. Foi exatamente a inversao disso -- limitar por nome e so
depois olhar presenca -- que fazia um membro online fora dos 30 primeiros nomes
nunca aparecer.

O predicado de participacao vive num lugar so (`active_members`) e e o mesmo de
`SearchChannelMembers` (autocomplete de mencao), entao autocomplete, contagem
total e previa nao podem divergir **entre si** sobre quem esta no canal. Os tres
divergem, porem, de `chat.channel_visible_to_user` -- que e quem decide o
acesso -- exatamente na medida em que canal publico tem membership implicita:
ver o aviso sobre `member_count` acima. O filtro
`chat.channels.workspace_id` impede um UUID de canal de outro tenant de resolver
aqui, e o `user_id = ANY(...)` e uma **intersecao**: uma entrada de presenca de
quem nao e membro deste canal nao seleciona nada.

Sem N+1: uma consulta de membros por requisicao, uma leitura de presenca por
requisicao, ordenacao deterministica (`lower(display_name)` com `user_id` como
desempate) e limite constante do servidor. A consulta de descricao/criador
(issue #894) e igualmente uma so por requisicao e de custo constante -- resolve
um criador, nunca um por membro. O `LEFT JOIN LATERAL` sobre uma linha unica
garante que as contagens voltem mesmo quando ninguem esta online.

## Adicionar membros (issue #398)

| Metodo | Rota publica                             | Descricao              |
| ------ | ---------------------------------------- | ---------------------- |
| POST   | `/api/chat/channels/{channelID}/members` | adiciona participantes |

Exige `Authorization: Bearer <access-token>` e sessao ativa. O workspace nao
aparece na rota: e resolvido no servidor a partir da sessao, como nas demais.

### Autorizacao

`domain.CanAddChannelMembers`, que segue o acesso canonico ao canal. Um membro
ativo com alcance publico pode adicionar em canal publico sem row explicita;
canal privado e guest exigem membership explicita. O store revalida a mesma
decisao dentro da transacao com `chat.channel_visible_to_user`, alem do estado
ativo de workspace, membership e conta. A matriz completa esta em
[rbac-matrix.md](../security/rbac-matrix.md).

Acesso negado a canal privado usa o mesmo `404` de canal inexistente, arquivado
ou de outro workspace.

O details expõe `can_add_members` separadamente de `can_manage_members` e
`can_remove_members`. O frontend usa somente o primeiro para mostrar o picker;
os demais continuam administrativos. Todos sao hints: POST e busca de
candidatos reavaliam `CanAddChannelMembers` a cada chamada.

### Corpo

```json
{ "user_ids": ["22222222-2222-4222-8222-222222222222"] }
```

`user_ids` e o **unico** campo aceito. `workspace_id`, `actor_id`, `role`,
`created_by`, `status` e qualquer afirmacao de elegibilidade sao derivados no
servidor e o decoder estrito responde `400` a um corpo que os carregue. O papel
do novo membro e sempre `member`.

### Limites

> **Canais e grupos nao possuem limite total fixo de participantes.** O endpoint
> aceita no maximo 25 IDs por requisicao por motivo operacional e de protecao
> contra abuso. Requisicoes sucessivas podem adicionar outros membros, sem teto
> de composicao. Nao existe estado "conversa cheia" e nenhuma resposta reporta
> capacidade esgotada.

- maximo de `domain.MaxAddMembersPerRequest` (25) IDs por requisicao, verificado
  na lista crua antes de qualquer parse. **E o tamanho de um lote HTTP, nao a
  capacidade da conversa**: exceder resulta em `400`, porque e uma propriedade
  da requisicao, nao do canal;
- lista vazia e recusada -- uma adicao que nao adiciona ninguem e erro de
  cliente, nao sucesso;
- IDs duplicados sao normalizados (canonicalizados e deduplicados), nao
  recusados;
- corpo limitado a 64 KiB pelo `maxBodyBytes` compartilhado;
- orcamento de 10 chamadas por usuario por 60s, **compartilhado com a rota de
  grupo** (acao `add_members`), para que trocar o tipo de conversa nao renda uma
  segunda cota.

### Semantica

**Inclusao imediata.** O dominio nao tem estado de convite pendente -- nao ha
tabela de convites e `chat.channel_members` nao tem coluna de status -- entao a
pessoa passa a participar no commit. "Convidar" e apenas linguagem de interface.

**Atomica.** Um unico `INSERT ... SELECT` decide elegibilidade e escreve na mesma
sentenca; se qualquer ID nao for elegivel, a transacao inteira e revertida e
ninguem e adicionado. Nao existe sucesso parcial.

**Idempotente.** A PK `(channel_id, user_id)` com `ON CONFLICT DO NOTHING` e o
arbitro: duplo clique, retry apos timeout e dois gestores adicionando a mesma
pessoa simultaneamente convergem em uma linha. Quem ja participava e contado em
`already_members`, nao tratado como erro.

**Autorizacao reavaliada na transacao.** O ator autenticado e passado ate o
store, que relê e bloqueia sua linha de `chat.workspace_members` exigindo
`owner`/`admin` ativo **dentro da mesma transacao que insere**. A verificacao no
service continua existindo apenas para recusar um chamador antes que a busca do
canal revele se um ID existe; ela nao e o controle. Um papel rebaixado, uma
membership suspensa ou removida entre as duas etapas resulta em `403`, sem
persistir nenhuma membership e sem publicar evento.

`#geral` e recusado: a participacao la e mantida pela sincronizacao de workspace.

### Resposta `200`

```json
{ "data": { "added": 2, "already_members": 1, "member_count": 14 } }
```

`member_count` e o total apos o commit, lido na mesma transacao. O cliente
atualiza o contador com esse valor em vez de incrementar um numero local, para
nao divergir de uma adicao concorrente.

### Erros

| Status | Codigo                | Quando                                                                                           |
| ------ | --------------------- | ------------------------------------------------------------------------------------------------ |
| 400    | `bad_request`         | `channelID` invalido, JSON malformado, campo desconhecido, lista vazia, ID nao-UUID, acima de 25 |
| 401    | `unauthorized`        | token ausente/invalido ou sessao inativa                                                         |
| 403    | `forbidden`           | chamador nao e owner/admin/moderator, **ou** algum usuario nao e elegivel                        |
| 404    | `not_found`           | canal inexistente, arquivado, de outro workspace                                                 |
| 415    | `bad_request`         | content type diferente de `application/json`                                                     |
| 429    | `rate_limited`        | orcamento excedido                                                                               |
| 503    | `service_unavailable` | handler nao conectado, ou limitador indisponivel (fail-closed)                                   |

O `403` **nao** distingue "chamador sem permissao" de "usuario inelegivel", nem
diz qual usuario, nem se ele esta suspenso, deletado, em outro workspace ou nao
existe. Distinguir isso transformaria a rota em um oraculo de contas. Nenhuma
resposta carrega SQL, nome de constraint, ID de usuario ou o valor recusado.

### Busca contextual de candidatos

| Metodo | Rota publica                                       |
| ------ | -------------------------------------------------- |
| GET    | `/api/chat/channels/{channelID}/member-candidates` |

Parametros: `query` (2 a 64 caracteres) e `limit` opcional (padrao 20, maximo
50, sempre clampado no servidor). O texto casa com o comeco de qualquer palavra do
nome, sem diferenciar maiusculas nem acentos, e quem tem o nome comecando por ele
vem primeiro. Nada mais e aceito — workspace e ator vem da
sessao, e um `workspace_id` na query string e simplesmente ignorado.

Autorizacao: a mesma de `POST .../members`: membro ativo com acesso canonico ao
canal. Canal privado sem membership explicita responde como inexistente. A
consulta também revalida conta ativa e `chat.channel_visible_to_user`, evitando
vazamento se o acesso for revogado entre o gate de servico e a leitura.

A resposta traz apenas `user_id` e `display_name`:

```json
{ "data": { "candidates": [{ "user_id": "...", "display_name": "Alvaro" }] } }
```

**Membros atuais sao excluidos por `NOT EXISTS` na propria consulta.** Isso
importa porque `online_members` do painel e uma previa _filtrada por presenca_:
um membro offline nao aparece nela. Usar essa lista para decidir elegibilidade
fazia um membro existente ser ofertado como selecionavel. O cliente nao envia
lista de membros e nao filtra por ela.

A busca e um snapshot: alguem pode entrar entre a pesquisa e a confirmacao.
`POST .../members` continua sendo a autoridade final e permanece idempotente —
uma corrida legitima resulta em `added: 0`, nao em erro.

### Evento em tempo real

Apos o commit -- e somente apos -- o hub publica `members.added` na sala do
canal:

```json
{
  "type": "members.added",
  "target_type": "channel",
  "target_id": "...",
  "members": { "actor_user_id": "...", "added_count": 2, "member_count": 14 }
}
```

O evento **nao nomeia ninguem**: quem pode ver um roster e decisao por leitor,
tomada pelo endpoint de detalhes, e nao por um broadcast enviado a todos os
inscritos de uma vez. O cliente o trata como "sua visao esta desatualizada" e
refaz o fetch, igual ao `pin.updated`.

#### `conversation.available` (user-scoped)

`members.added` vai para os **assinantes** do alvo — e quem acabou de ser
adicionado nao e assinante ainda, entao nao o receberia. Por isso, apos o commit,
o hub envia tambem:

```json
{ "type": "conversation.available", "target_type": "channel", "target_id": "..." }
```

diretamente as sessoes dos usuarios **efetivamente inseridos**, sem depender de
subscription alguma.

- Destinatarios vem do `RETURNING` da transacao (`AddedUserIDs`), nunca do
  payload da requisicao: um `user_ids` que nomeia alguem que ja era membro nao
  gera sinal para essa pessoa, e um retry com `added: 0` nao gera sinal nenhum.
- Entregue apenas a sessoes do mesmo workspace, e a todas as sessoes vivas do
  destinatario.
- Nao carrega nomes, e-mails, papeis, conteudo nem qualquer identidade de
  terceiros — em particular, nao nomeia as outras pessoas adicionadas na mesma
  operacao. O unico ID presente e `recipient_user_id`, o proprio destinatario:
  ele e a chave de roteamento entre instancias, e nomear o destinatario para o
  destinatario nao revela nada. E um evento por destinatario, exatamente para
  que nenhum deles aprenda sobre os outros.
- **Nao concede acesso**: o cliente reage recarregando `GET /api/chat/sidebar`,
  que reavalia a participacao no servidor.
- Uma falha de publicacao pos-commit nao desfaz a membership; a sidebar fica
  correta no proximo carregamento.

E por isso que nao ha duplicacao entre HTTP e WebSocket: **ha um unico caminho de
reconciliacao**, o refetch, que substitui a secao inteira em vez de anexar. A
resposta HTTP e o evento chegando juntos custam um fetch a mais e nada mais.
Nenhum evento e publicado quando a operacao falha ou quando ninguem foi
adicionado.

#### Entrega entre instancias

Os dois eventos atravessam o `BroadcastBus`, porque a sessao interessada
raramente esta no pod que executou a escrita. Cada um mantem seu escopo:

|                              | `members.added`                     | `conversation.available`          |
| ---------------------------- | ----------------------------------- | --------------------------------- |
| Escopo                       | alvo (sala)                         | usuario                           |
| Roteamento remoto            | assinantes do `(workspace, target)` | `recipient_user_id`               |
| Exige subscription           | sim                                 | nao                               |
| Reautorizacao no no receptor | por assinante, no fan-out           | do destinatario, antes da entrega |

O barramento e uma fronteira de confianca: um envelope que chega por ele nomeia
o proprio escopo, e nada disso foi decidido por quem o recebe. Por isso:

- **Canonicalizacao estrita.** Tipo, workspace, alvo, tipo de alvo, `event_id` e
  `source_instance_id` sao validados; UUIDs sao normalizados; campos de outros
  tipos de evento sao descartados. Envelope invalido e derrubado sem entrega.
- **Reautorizacao.** `members.added` reusa o caminho normal de broadcast, que ja
  reavalia o acesso de cada assinante no fan-out. `conversation.available` e
  reautorizado contra o alvo antes de chegar a qualquer sessao — a API da
  sidebar nao e a unica barreira. Negacao, erro e timeout **falham fechado**.
- **Sem eco e sem republicacao.** `source_instance_id` descarta a copia que
  volta para quem publicou, e um evento recebido do barramento nunca e
  republicado nele.

Uma falha de publicacao no barramento e best-effort, como nos demais eventos:
custa uma visao desatualizada ate o proximo refetch, nunca a membership que ja
foi commitada.

## Roster administravel e remocao de membro (issue #469)

O painel de detalhes precisa responder duas perguntas que `GET .../details` nao
responde: **quem pertence ao canal** (e nao quem esta online agora) e **quem
este chamador pode remover**. Sao duas rotas e um campo.

| Metodo | Rota publica                                      | Descricao                     |
| ------ | ------------------------------------------------- | ----------------------------- |
| GET    | `/api/chat/channels/{channelID}/members`          | membership administravel      |
| DELETE | `/api/chat/channels/{channelID}/members/{userID}` | remove um membro (issue #685) |

### `GET .../members`

Existe porque `online_members` **nao e roster**: o filtro de presenca e aplicado
dentro da propria consulta, antes de `ORDER BY`/`LIMIT`, entao um membro offline
nao tem linha na previa -- e um membro sem linha na tela nao pode ser removido.
Esta rota le `chat.channel_members`, que e exatamente a populacao que o DELETE
abaixo apaga.

Autorizacao: a mesma do DELETE -- `domain.CanManageChannelMembers` e canal que
nao seja `#geral` --, verificada **antes** de o canal ser lido. Um chamador que
nao administra canais recebe `403` sem descobrir se o UUID existe; um canal que
ele nao ve continua sendo `404`; `#geral` e recusado porque sua membership
pertence ao sync do workspace e nao ha nada a administrar por aqui.

```json
{
  "data": {
    "member_count": 12,
    "members": [
      {
        "user_id": "22222222-2222-4222-8222-222222222222",
        "display_name": "Alvaro Neto",
        "avatar_url": "/media/avatars/alvaro.png",
        "role": "moderator"
      }
    ]
  }
}
```

- `member_count` e a membership inteira, via `COUNT(*) OVER ()` na mesma
  consulta da pagina, e **nunca** `members.length`: a pagina e limitada a
  `domain.MaxChannelDetailsMembers` (30), como a previa de participantes de
  grupo.
- `members[].role` e o papel no canal (`member` | `moderator`), lido da mesma
  linha que o DELETE apaga.
- **Sem `presence`.** Esta lista e membership; quem esta conectado e resposta do
  store de realtime, e um campo aqui seria uma segunda resposta, mais velha,
  para a mesma pergunta.
- Predicado identico ao da CTE `active_members` da previa: canal ativo neste
  workspace, membership de workspace ativa, conta ativa e nao apagada. Um canal
  publico sem linhas explicitas responde `member_count: 0` -- os leitores
  implicitos nao sao membros e nao aparecem aqui (ver a nota de `member_count`
  acima; a decisao pertence a #883).

Compartilha o orcamento de leitura, como `GET .../details`: o painel consulta
esta rota ao abrir e apos cada mudanca de membership.

**Uma pagina, sem cursor.** A rota entrega os 30 primeiros por nome e o total
real; nao existe parametro de pagina e nenhuma rota lista o excedente hoje.
Num canal com mais de 30 membros explicitos, o painel diz quantos tem em maos
(`N de M membros carregados.`) e a acao de remocao alcanca exatamente essas
linhas. Navegar a colecao inteira -- compacto de cinco, `Ver todos`/`Mostrar
menos`, lista completa/paginada -- e a
[issue #895](https://github.com/nicrepository/nchat/issues/895), que declara
essa responsabilidade como sua e deixa a remocao com a #469. O contrato aqui
foi desenhado para ela: a ordenacao e deterministica
(`lower(display_name), user_id`), o total vem separado da pagina e um cursor
pode ser acrescentado sem mudar nenhum campo existente.

| Status | Codigo                | Quando                                                        |
| ------ | --------------------- | ------------------------------------------------------------- |
| 400    | `bad_request`         | `channelID` nao e UUID valido                                 |
| 401    | `unauthorized`        | token ausente/invalido ou sessao inativa                      |
| 403    | `forbidden`           | chamador nao administra membros, ou canal `#geral`            |
| 404    | `not_found`           | canal inexistente, arquivado, de outro workspace ou invisivel |
| 429    | `rate_limited`        | orcamento de leitura excedido                                 |
| 503    | `service_unavailable` | handler nao conectado                                         |

### `DELETE .../members/{userID}`

A remocao administrativa, distinta do auto-desligamento
(`DELETE /api/chat/channels/{channelID}/membership`, que so age sobre o proprio
chamador). A rota nomeia o alvo; workspace e ator vem da sessao. **Nao ha
corpo** -- nao existe campo para um cliente afirmar workspace, papel ou
permissao.

- **Autorizacao:** `domain.CanManageChannelMembers`, separado da capability de
  adicao e re-derivado no servidor a cada chamada; `#geral` e recusado.
- **Auto-remocao e recusada** com `400`: sair da conversa e a operacao de
  `DELETE .../membership`, e reusar esta rota escreveria "removeu" na timeline
  sobre quem saiu.
- **Idempotente:** remover quem ja nao e membro responde `204` e nao publica
  nada -- nao ha mudanca a anunciar.
- **Transacional:** a linha de `chat.channel_members` e o evento
  `conversation_member_removed` sao escritos na mesma transacao, e o
  `conversation.event` correspondente so e publicado **apos** o commit. O
  historico do removido permanece: a operacao toca membership, nada mais.
- **Resposta:** `204` sem corpo. O cliente reconcilia refazendo as leituras
  autorizadas (`GET .../details` e `GET .../members`), nunca a partir da
  resposta.

| Status | Codigo                | Quando                                                       |
| ------ | --------------------- | ------------------------------------------------------------ |
| 204    | --                    | removido, ou o alvo ja nao era membro                        |
| 400    | `bad_request`         | ID invalido, ou o alvo e o proprio chamador                  |
| 401    | `unauthorized`        | token ausente/invalido ou sessao inativa                     |
| 403    | `forbidden`           | sem permissao de gestao, ou `#geral`                         |
| 404    | `not_found`           | workspace nao resolvido                                      |
| 429    | `rate_limited`        | orcamento de escrita excedido (acao `remove_member`, 10/60s) |
| 503    | `service_unavailable` | handler nao conectado                                        |

### `can_remove_members` em `GET .../details`

Campo booleano, sempre enviado, com a decisao do servidor sobre **remover**.
Convive com `can_manage_members` e nao deve ser deduzido da capability de add:
adicionar segue acesso, enquanto remover continua administrativo (ver
[chat-group-details.md](./chat-group-details.md)). Como o vizinho, e dica de
renderizacao: ausente ou invalido e lido como `false`, e o DELETE reavalia a
decisao de qualquer forma.

### Tempo real

A remocao publica `conversation.event` com o id da mensagem de sistema, apos o
commit -- **nao existe** `members.removed`, e nenhum evento novo foi criado para
esta issue. Para os demais clientes esse evento e sinal de invalidacao: o painel
aberto refaz `details` e `members`, e o estado persistido continua sendo a
autoridade. O removido perde acesso pela reautorizacao que o fan-out ja faz por
assinante, e sua sidebar converge pelo refetch que o mesmo evento dispara.
