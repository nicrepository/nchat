# Exposição individual de mensagens: arquitetura aprovada (#1364, com #1226)

**Status: ARQUITETURA APROVADA, IMPLEMENTADA EM PARTE E INATIVA.** O responsável de Produto
aprovou as decisões A-1 a A-9 em 30/12/2026 (§14). Existem a tabela, o store, o endpoint, a
detecção na tela, o envio pelo cliente e o novo gatilho de invalidação (E1 a E6, §15), além da
policy por workspace, do contexto de acesso, da remoção por exclusão de conta e da autorização
reutilizável para consultas (P1 a P6 da #1226; o aviso da P5 é texto, procedimento e scripts, e
**não foi divulgado**). O gate de coleta (E7, §13) está implementado e **fechado**. **A capability está
desligada em todos os ambientes e as condições do gate não estão cumpridas**: nada é coletado, enviado ou exibido, e as duas issues seguem abertas. Os
detalhes técnicos T-1 a T-9 estão no §14.1.

Complementa o [ADR-0006](../adr/0006-read-cursor-source-of-truth.md), §§4, 7, 8 e 14.3.1.
Base: `develop` em `95e9b742`. Experimentos:
[`scripts/poc/read-exposure-1364`](../../scripts/poc/read-exposure-1364/run.sh).

## 1. Resumo

| Tema                    | Definição                                                                                                                                                                                            |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Armazenamento (A-1)     | Tabela própria, com um mapa de 256 bits por leitor, conversa e bloco de 256 sequências (R2)                                                                                                          |
| Por que não faixas      | Cada mensagem própria abre uma lacuna. Com 1.000 faixas, contar 50 mensagens leva 57 a 137 ms na melhor consulta testada, contra 7 a 8 ms, e gravar uma exposição gera 10,3 KB de WAL, contra 0,3 KB |
| Tamanho                 | Limitado **por bloco**, não por tabela. A tabela cresce com os blocos ocupados (§5.1)                                                                                                                |
| Protocolo (A-2)         | Operação própria, `POST …/exposures`, com até 100 ids. O servidor resolve as sequências                                                                                                              |
| Horário (A-3)           | Minuto do primeiro registro no servidor, só em DM direta                                                                                                                                             |
| Saída e reentrada (A-4) | Modelo M4, sem histórico de períodos. Um contexto de acesso emitido e conferido pelo servidor recusa pendências anteriores a uma revogação (§7.2)                                                    |
| Policy (A-9)            | Por workspace, desativada por padrão. Vale para coletar e para consultar (§8)                                                                                                                        |
| Bloqueio de ativação    | A coleta não liga antes da policy e dos mecanismos de autorização da #1226                                                                                                                           |

## 2. Diretrizes de Produto aprovadas (30/12/2026)

- **D-1:** "Lido" representa exposição individual da mensagem.
- Marcar como não lida preserva os receipts já registrados.
- **D-2:** leituras históricas válidas sobrevivem à saída e à reentrada.
- **D-5:** nenhum receipt é fabricado a partir de backfill, seeding ou cursor cumulativo.

O modelo técnico e a policy foram aprovados depois, em A-1 a A-9 (§14).

### 2.1 Conceitos que não se substituem

| Conceito             | O que afirma                                                  | Onde vive                                  |
| -------------------- | ------------------------------------------------------------- | ------------------------------------------ |
| DELIVERED            | Chegou a um dispositivo. O NChat não tem esse sinal (#687 §1) | Não existe                                 |
| READ cumulativo      | "Li até aqui". Move badge e fronteira                         | `read_seq`, `unread_seq` e o cursor legado |
| Exposição individual | Esta mensagem ficou visível na tela de um leitor autorizado   | `chat.message_exposure` (§5), ainda vazia  |
| ACKNOWLEDGED         | O leitor confirmou explicitamente                             | `chat.message_acknowledgements`            |
| Não lida (privado)   | Estado do próprio leitor. Pode recuar                         | `unread_epoch` e as fronteiras acima       |

A exposição é uma afirmação do cliente do leitor. Não prova compreensão e não é
evidência jurídica: um cliente modificado pode declarar o que não mostrou.

### 2.2 O que não gera exposição

Mark-all, avanço do cursor, backfill, seeding, deep link sem que a mensagem apareça,
mensagem própria, envio ou resposta, ACKNOWLEDGED e mensagem apenas carregada. A regra
se sustenta porque a tabela só tem um escritor, e ele só aceita ids declarados expostos.

### 2.3 Critério de exposição na tela

O critério da #1219 (`readVisibility.ts`, `useReadCursor.ts`) serve de base: metade da
linha ou da viewport visível, aba visível, janela com foco, posição de abertura
resolvida e leitor no controle do scroll. Faltam duas coisas:

1. **Todas as linhas expostas, não só a última.** `latestExposedMessage` devolve uma
   posição. A exposição precisa do conjunto, sem medir de novo o que já foi enviado.
2. **Tempo mínimo.** Hoje basta um evento de scroll com a linha visível, então uma
   rolagem rápida credita o que passou por um quadro. Isso é tolerável para um cursor
   cumulativo e não para "esta mensagem foi lida". A linha precisa cumprir a regra
   **continuamente por 500 ms** (A-6). Perder qualquer condição, inclusive foco ou aba
   visível, zera a contagem.

As duas existem em `useExposureDetection.ts` (E4) e só rodam na conversa cuja linha da sidebar
trouxe `exposure_context`, o que **não acontece com a capability desligada**. Sem o contexto não há
listener, observer, timer nem coleta de ids. Com ele:

- só as linhas montadas são medidas, um único timer serve a todas, e nenhum estado do React muda;
- a contagem é por elemento montado: uma linha remontada ou reaproveitada recomeça;
- blur, foco e troca de visibilidade sempre recomeçam a contagem, mesmo que a página ainda
  declare ter foco;
- uma linha nova conta a partir do quadro que a mostra, não do commit do React: com a página
  ocupada, a pintura pode vir centenas de milissegundos depois;
- enquanto uma navegação controla o scroll nada conta, e a tela é reavaliada a cada 500 ms,
  porque o fim do trajeto nem sempre gera scroll ou commit;
- cada id é informado uma vez por contexto (sessão e conversa). Outro contexto recomeça do zero.

Depois de "marcar como não lida", a leitura automática fica suspensa até o leitor
interagir (#1316). A exposição segue a mesma suspensão: sub-reporta, não fabrica.

## 3. Contratos existentes

| Contrato                                                                | Uso na arquitetura                                                                                                                                                                                                                |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `message_seq` por trigger, com lock do contador até o commit (000078)   | **Reuso.** Se a seq N está visível, toda seq menor já foi decidida. Lacunas são definitivas. A numeração é imutável                                                                                                               |
| Histórico numerado em `-1, -2, …`                                       | **Reuso.** Bloco `seq >> 8` e bit `seq & 255` funcionam com negativos (testado)                                                                                                                                                   |
| `readTargets[…].authorized` (`conversation_read_state_store.go`)        | **Reuso integral** na nova escrita: workspace, conversa, membership e `channel_visible_to_user` no snapshot do statement                                                                                                          |
| `read_seq`, `read_seq_advanced_at`, `unread_seq`, `unread_epoch`        | **Não consultados nem alterados.** São cumulativos ou privados                                                                                                                                                                    |
| Coalescência, backoff e `sessionStorage` (#1220, `readCursorWriter.ts`) | **Padrão reutilizado**, com outra estrutura: o writer guarda só a maior posição, e aqui é preciso um conjunto de ids                                                                                                              |
| `read_cursor.updated` (#1222, #1223)                                    | Sem mudança. Exposição não interessa às outras sessões do leitor                                                                                                                                                                  |
| `read_counts.invalidated` (#1222, inativo)                              | **Mudou de gatilho (E6).** Partia de `state.Moved`, o avanço do cursor. Agora só `ExposureRecorder` o aciona, por bits novos (§12)                                                                                                |
| Roster da #883 (`ListChannelMemberRoster`)                              | Membership **atual**: `channel_members` com workspace e conta ativos. Não responde quem leu nem quem podia ler antes                                                                                                              |
| Entrada e saída                                                         | Canal apaga a linha. DM usa `status`/`left_at`, e a reentrada limpa `left_at`. `joined_at` não serve de prova: a reativação por menção (`message_store.go`, `auto_added_dm_members`) não o atualiza. Não há histórico de períodos |
| Exclusão de mensagem                                                    | Só lógica (`status = 'deleted'`), sem caminho de volta. A sequência permanece                                                                                                                                                     |

**Consequência do roster.** Um canal público é legível sem linha em `channel_members`, e
esses leitores não entram em `member_count`. "Lido por N" pode ser maior que o número de
membros. Por isso não há "N de M".

## 4. Alternativas de armazenamento

| Alternativa                              | Exata          | Limite de recursos                         | Conclusão                                                                      |
| ---------------------------------------- | -------------- | ------------------------------------------ | ------------------------------------------------------------------------------ |
| `receipt_seq` isolado                    | Não            | Sim                                        | Rejeitada no ADR §14.3.1. Não reaberta                                         |
| Linha por mensagem e leitor              | Sim            | Não                                        | Proibida (#687 §8). Medida só como referência: 136 bytes por mensagem e leitor |
| **R1.** `int8multirange` na mesma linha  | Sim            | **Não**                                    | O valor cresce com a fragmentação e é regravado inteiro a cada escrita         |
| R1 com posições neutras fundidas         | Sim, com regra | Só reduz o problema                        | §4.2. Não resolve saltos e enfraquece a auditoria                              |
| Log com uma linha por lote               | Sim            | Não                                        | Lendo ao vivo, cada lote tem uma mensagem: vira a tabela proibida              |
| **R2.** Bits por bloco de 256 sequências | Sim            | **Sim, por bloco**. A tabela cresce (§5.1) | **Aprovada (A-1)**                                                             |

### 4.1 Por que as faixas não servem

Uma mensagem própria não gera receipt, logo abre uma lacuna. A fragmentação não vem de
um leitor que pula mensagens, e sim de qualquer conversa em que ele escreve. Numa
conversa de 10.000 mensagens, **todas vistas**:

| Mensagens próprias | Faixas em R1 | Bytes em R1 | Bytes de dados em R2 |
| ------------------ | ------------ | ----------- | -------------------- |
| 0%                 | 1            | 32          | 1.600                |
| 2%                 | 182          | 3.832       | 1.600                |
| 10%                | 900          | 18.912      | 1.600                |
| 50% (DM)           | 2.505        | 52.616      | 1.600                |

Com cabeçalho de linha e índice, R2 custa cerca de 8 KB nesse exemplo, qualquer que seja
a fragmentação.

Uma DM equilibrada é o pior caso das faixas. Outros problemas de R1:

- **GiST não filtra.** O índice guarda só a faixa que cobre tudo. No plano medido, ele
  devolveu os 500 leitores para cada mensagem, inclusive as que ninguém viu, e a
  rechecagem descartou metade. Também exige a extensão `btree_gist`, que o projeto não
  usa, e elimina o HOT.
- **A linha errada cresce.** `conversation_read_state` é lida pela sidebar e disputada
  pelo cursor. As faixas a levariam ao TOAST e somariam contenção a `/read` e `/unread`.
- **Linha sem cursor.** `last_read_at` é `NOT NULL`. Registrar uma exposição de quem
  ainda não tem linha obrigaria a inventar uma fronteira de leitura.

### 4.2 Fundir posições neutras

Própria, excluída antes de vista e número sem mensagem poderiam ser absorvidas: nenhuma
delas recebe receipt daquele leitor, e a seção 3 mostra que uma lacuna abaixo de uma seq
visível nunca será preenchida. Portanto a fusão **não** fabricaria exposição. Ainda
assim, não é recomendada: exige consultar as mensagens da lacuna a cada escrita, muda o
significado do dado para "exposta ou neutra" e não ajuda quem salta trechos. Em R2 a
questão não existe, porque uma lacuna dentro do bloco não custa nada.

## 5. Modelo aprovado

```sql
-- Resumo. A definição é migrations/chat/000086_message_exposure.up.sql.
CREATE TABLE chat.message_exposure (
    workspace_id       uuid NOT NULL,
    channel_id         uuid,               -- (workspace_id, channel_id) → chat.channels, em cascata
    dm_conversation_id uuid,               -- (workspace_id, dm_conversation_id) → chat.dm_conversations, idem
    block              bigint   NOT NULL,  -- message_seq >> 8
    user_id            uuid     NOT NULL,
    bits               bit(256) NOT NULL,  -- bit message_seq & 255
    exposed_min        int[],              -- minuto do primeiro registro por bit; só em DM direta
    CHECK ((channel_id IS NULL) <> (dm_conversation_id IS NULL))
) WITH (fillfactor = 85);
-- Únicos parciais: (channel_id, block, user_id) e (dm_conversation_id, block, user_id)
-- 000088: índice por user_id e barreira contra gravação tardia, para a exclusão de conta (§8.3)
```

A escrita está em `message_exposure_store.go` (E2). Num único statement ela autoriza, resolve
os ids em sequências, agrupa por bloco e faz a união com `|`. O mesmo statement confere a policy
(§8), a sessão e o contexto de acesso (§7.2). O [`expose.sql`](../../scripts/poc/read-exposure-1364/expose.sql)
do PoC fica só como referência dos experimentos.

O banco também garante: workspace igual ao da conversa, por FK composta; exatamente um alvo; ao
menos um bit por linha; bloco dentro do que `message_seq >> 8` alcança; e, quando há horários,
256 posições com minuto exatamente onde há bit, nunca em canal. A linha não enxerga o tipo da DM,
então "grupo não tem horário" é regra do store. O role de runtime tem o DML comum do schema, que
inclui `DELETE`; ele não pode truncar, alterar ou apagar a tabela.

| Propriedade             | Como é obtida                                                                                         |
| ----------------------- | ----------------------------------------------------------------------------------------------------- |
| União sem perda         | `bits = bits \| novo` sobre a última linha commitada. É comutativa: ordem e concorrência não importam |
| Repetição sem efeito    | `WHERE (bits \| novo) <> bits`. Não cria versão de linha; o lock ainda custa cerca de 96 bytes de WAL |
| Sem deadlock            | `ORDER BY block`. É obrigatório: sem ele, escritas simultâneas travaram (§6)                          |
| Fonte única             | Só esta tabela afirma exposição. Ela não deriva do cursor, e o cursor não deriva dela                 |
| Não é mensagem × leitor | Uma linha por bloco de 256 mensagens em que o leitor viu algo                                         |

### 5.1 Crescimento

**O tamanho é limitado por linha, não por tabela.** O número de linhas é a soma, para cada
leitor, dos blocos em que ele viu ao menos uma mensagem.

| Cenário                                                  | Custo aproximado, com linha e índice | Por exposição |
| -------------------------------------------------------- | ------------------------------------ | ------------- |
| Bloco lido por inteiro, sem horário                      | 208 bytes por bloco                  | 0,8 byte      |
| Bloco lido por inteiro, com horário                      | 1,7 KB por bloco                     | 6,6 bytes     |
| **Pior caso: uma única exposição no bloco**, sem horário | Os mesmos 208 bytes                  | **208 bytes** |

Os valores derivam do §6.3 (tamanho total dividido por 117.300 blocos). No pior caso, o
custo por exposição **supera** o de uma linha por mensagem e leitor, que é de 136 bytes. Ele
exige leitura esparsa, por exemplo só por deep links distantes entre si. Mesmo então, um
leitor não passa de uma linha por bloco da conversa. O bloco esparso com horário não foi
medido.

- 500 leitores que veem 250.000 mensagens por ano, em sequência: cerca de 100 MB por ano.
- As mesmas pessoas vendo **uma** mensagem em cada um desses 977 blocos: os mesmos 100 MB,
  para 256 vezes menos exposições.

Não há teto para a tabela, e nenhuma exposição válida é descartada para contê-la. O
crescimento pede monitoramento. A cardinalidade real só será conhecida na validação (#1232).

### 5.2 Tamanho do bloco

Blocos de 1.024 têm desempenho parecido, mas o minuto por mensagem ocuparia 4 KB por
linha e iria para o TOAST. Com 256, a linha com horário tem até cerca de 1,2 KB e fica
em página. O tamanho é definitivo depois da ativação.

### 5.3 Horário individual

| Opção                                  | Exatidão                    | Custo por mensagem e leitor | Avaliação                                |
| -------------------------------------- | --------------------------- | --------------------------- | ---------------------------------------- |
| `read_seq_advanced_at`                 | Errada: é do cursor         | 0                           | Rejeitada (ADR §6.2.1)                   |
| Não mostrar horário                    | —                           | 0,8 byte                    | Contraria `Lido · 10:08` em DM (#687 §1) |
| **Minuto por mensagem, `exposed_min`** | Minuto do primeiro registro | 6,6 bytes                   | **Aprovada (A-3)**, só em DM direta      |
| Instante com microssegundos            | Maior que a tela mostra     | Cerca do dobro (estimado)   | Guarda detalhe de comportamento sem uso  |

- **É o instante do registro**, no relógio do banco, e não o da tela. A diferença normal
  é a janela de envio, de cerca de 2 s; depois de uma falha de rede pode ser maior.
- **O primeiro registro vence.** O minuto já gravado é mantido por `COALESCE`, e não por
  `LEAST`, como no PoC: com `LEAST`, repetir uma mensagem depois de o relógio do banco recuar
  mudaria um horário já registrado.
- **O minuto é o que contém o instante**, em minutos inteiros desde a época, em UTC, com `floor`.
  O cast do PoC arredondava: a partir do segundo 30 gravava o minuto seguinte.
- **Escopo aprovado:** só DM direta (`dm_conversations.type = 'direct'`). Em grupos e canais
  a coluna fica nula, e uma lista nominal ali não terá horário.
- **É irreversível num sentido:** horário não coletado não pode ser reconstruído. Ligar a
  coleta depois deixa as exposições anteriores sem horário.

### 5.4 Estabilidade da sequência

O bit só tem sentido enquanto `message_seq` apontar para a mesma mensagem. Por isso:

- **Renumerar uma conversa com exposições é proibido.** Apagar exposições não é um mecanismo
  de manutenção, e nenhum procedimento pode usá-lo para liberar uma renumeração.
- O banco já impede a alteração comum: o guard da 000078 recusa mudar a identidade da mensagem
  e uma sequência já atribuída. A recuperação prevista (`recover-message-seq-*.sql`) preserva
  os contadores.
- Os downs da 000078 e da 000079 ficam proibidos enquanto a tabela tiver linhas. As duas já
  foram aplicadas e não podem ser editadas. O runner desfaz a migration mais nova primeiro, e o
  down da 000086 recusa rodar com linhas, então ele não chega às duas. **Executar os arquivos
  à mão não encontra essa barreira**: a proibição está no
  [runbook](../runbooks/production-blue-green-deployment.md).
- Um restore precisa trazer mensagens, contadores e exposições do mesmo snapshot.
- Se um incidente tornar uma sequência inválida, a coleta e a consulta param e o caso segue
  para recuperação revisada, que preserva a ligação entre mensagem e evidência.

Isso restringe o ADR §6.2.1, que admitia renumerar zerando `read_seq`.

## 6. Experimentos

```bash
bash scripts/poc/read-exposure-1364/run.sh          # casos e benchmark, cerca de 15 min
bash scripts/poc/read-exposure-1364/run.sh cases    # só os contraexemplos
```

**Ambiente:** Docker Desktop no Windows 11, 12 CPUs, 8 GB para o Docker. Imagens do CI,
por digest: PostgreSQL 16.10-alpine e 18.6. `shared_buffers` 512 MB; autovacuum,
`synchronous_commit` e JIT desligados. **Dados:** 500 leitores por conversa, mais 100
conversas de 500 leitores como ruído. "N faixas" são N mensagens isoladas, uma sim e uma
não; "1 faixa" são 2.000 seguidas.

> Resultados sintéticos, em cache e numa máquina de desenvolvimento. Servem para comparar
> as alternativas entre si. **Não** demonstram capacidade de produção; isso é da #1232.

### 6.1 Contraexemplos

Rodam sobre as migrations reais, a sequência ativada pelo script do operador e o SQL real
de `markReadQuery` e `markUnreadQuery`, extraído do Go. **20 de 20 passam nas duas
versões**, com R1 e R2 lado a lado.

| Exigido                             | Verificado                                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------------------------- |
| 1–40 e 98–100 sem creditar 41–97    | Conjunto exato, sem as próprias                                                             |
| Exposição anterior ao cursor        | Registrada com `read_seq = 600`, que não se move                                            |
| `created_at` oposto a `message_seq` | Só a mensagem vista é creditada                                                             |
| Mark-all sem exposição              | `read_seq` vai ao fim e nenhuma exposição aparece                                           |
| Mark-unread preserva                | `unread_epoch` sobe e o conjunto não muda                                                   |
| Saída, ausência e reentrada         | Período 1 mantido, ausência vazia, e uma mensagem da ausência conta quando é vista          |
| União concorrente                   | 8 sessões simultâneas do mesmo leitor, 599 de 599 exposições                                |
| Duplicatas                          | Nenhuma linha regravada                                                                     |
| Autor excluído                      | Mensagem do autor conta 2, a do leitor também                                               |
| Isolamento                          | Ids de outro canal ou workspace são ignorados; conversa sem acesso é recusada               |
| READ ≠ ACKNOWLEDGED                 | Nenhum acknowledgement criado                                                               |
| Também                              | Suspensão do membro, mensagem excluída, sequências negativas e coerência entre bit e minuto |

### 6.2 Tamanho por leitor

| Faixas | R1 sem compressão | R1 gravado | Blocos de R2 | Bits de R2 | Linha de R2 | Linha de R2 com minutos |
| ------ | ----------------- | ---------- | ------------ | ---------- | ----------- | ----------------------- |
| 1      | 29                | 29         | 8            | 296        | 117         | 1.152                   |
| 100    | 2.112             | 763        | 1            | 37         | 117         | 576                     |
| 1.000  | 21.008            | 7.347      | 8            | 296        | 117         | 676                     |
| 10.000 | 210.008           | 73.263     | 79           | 2.923      | 117         | 682                     |

Bytes por `pg_column_size`, iguais nas duas versões.

O padrão alternado comprime bem em R1. Lacunas irregulares comprimem menos.

### 6.3 Armazenamento: 300 leitores × 100.000 mensagens, 2% próprias, tudo visto

| Forma                                           | Heap e TOAST | Índices  | Bytes por mensagem e leitor |
| ----------------------------------------------- | ------------ | -------- | --------------------------- |
| R1                                              | 4,8 MB       | < 0,1 MB | 0,17                        |
| **R2**                                          | 16,7 MB      | 6,6 MB   | 0,8                         |
| R2 com minutos em todas as mensagens            | 183,4 MB     | 6,6 MB   | 6,6                         |
| Linha por mensagem e leitor (extrapolada de 3%) | 2.192 MB     | 1.690 MB | 136                         |

**R1 ocupa menos quando quase tudo é contíguo.** A escolha por R2 vem do custo de escrita
e de consulta e do limite garantido, não do espaço.

### 6.4 Registrar mais uma mensagem

Um cliente, latência média em ms (PG 16 / PG 18) e WAL por escrita (PG 16):

| Faixas | R1            | R1 com GiST   | R2          | R2 com minutos | WAL R1  | WAL R2 | WAL R2 com minutos |
| ------ | ------------- | ------------- | ----------- | -------------- | ------- | ------ | ------------------ |
| 100    | 1,30 / 1,07   | 4,75 / 1,03   | 1,76 / 0,17 | 1,08 / 0,30    | 1,2 KB  | 0,3 KB | 0,9 KB             |
| 1.000  | 5,43 / 3,21   | 5,66 / 3,30   | 0,55 / 0,14 | 1,17 / 0,29    | 10,3 KB | 0,3 KB | 1,1 KB             |
| 10.000 | 34,96 / 21,99 | 35,74 / 21,72 | 0,31 / 0,18 | 0,69 / 0,29    | 89,2 KB | 0,8 KB | 0,6 KB             |

A latência em PG 16 oscilou nesta máquina; com 100 faixas, a diferença entre R1 e R2 fica
dentro do ruído. O WAL é o sinal estável. Com 1 faixa, todas as escritas do teste são
repetições, por isso ela não aparece na tabela.

HOT perto de 100% em R1 sem GiST e em R2; 0% em R1 com GiST.

**Oito conexões, mesma conversa:** com 1.000 faixas, R1 fez 776 / 876 escritas
por segundo e R2, 3.787 / 14.512 (PG 16 / PG 18). Com um único leitor em 8 conexões, quase
tudo vira repetição, e as duas formas têm custo parecido até 1.000 faixas.

**Ordem de lock:** 8 sessões do mesmo leitor, 8 blocos por escrita: nenhum
deadlock com `ORDER BY block`. Com ordens opostas, 69 / 65 em 80 escritas.

### 6.5 Contagem em lote: 50 mensagens × 500 leitores

Latência média em ms (PG 16 / PG 18):

| Faixas | R1 com `@>`, sem índice | R1 com `@>` e GiST | R1 por interseção | **R2**      | R2 com minutos |
| ------ | ----------------------- | ------------------ | ----------------- | ----------- | -------------- |
| 1      | 5,0 / 5,4               | 1,5 / 1,3          | 1,9 / 1,7         | 2,9 / 2,1   | 4,1 / 3,5      |
| 100    | 373 / 65                | 343 / 67           | 22 / 15           | 8,6 / 6,7   | 13,3 / 12,9    |
| 1.000  | 3.553 / 556             | 3.593 / 562        | 137 / 57          | 8,2 / 7,2   | 10,3 / 8,7     |
| 10.000 | 35.718 / 4.819          | 35.098 / 4.815     | 1.248 / 486       | 13,5 / 15,6 | 17,8 / 16,3    |

Com `@>` e 10.000 faixas houve uma execução só. A diferença entre as versões em R1 é grande
e a causa não foi isolada; as imagens também usam bibliotecas C diferentes. Com 1 faixa, R1
é igual ou melhor que R2.

Em R1, `@>` relê o valor inteiro para cada par de mensagem e leitor. A interseção relê uma
vez por leitor e é a melhor forma testada de R1, mas ainda cresce com as faixas.
A contagem em R2 usa o único `(conversa, bloco, leitor)` e não precisa de outro índice.

### 6.6 O que não foi medido

Volume real, disco frio, réplicas, autovacuum sob carga contínua, latência de ponta a
ponta e o efeito no envio de mensagens. Ficam para a #1232.

Os contraexemplos do PoC rodam em canal privado. A E2 os repete em Go sobre o store real, em
canal geral, público e privado, DM direta e grupo, nas duas versões do PostgreSQL
(`message_exposure_postgres_test.go`). A detecção na tela e os 500 ms do §2.3 têm testes com
relógio controlado e foram conferidos à mão em Chromium, WebKit e Firefox, com a capacidade
ligada só na página de teste. O E2E permanente está em `e2e/messaging/message-exposure.spec.ts`
(§15).

### 6.8 Custo do endpoint e calibração de T-9

Medido na E3, no statement completo (autorização, contexto e gravação), com lotes de 100 ids em
PostgreSQL 16.10 e 18.6 locais. Faixas entre versões e rodadas:

| Lote de 100 ids                   | p50         | p95          |
| --------------------------------- | ----------- | ------------ |
| Num só bloco                      | 1,1–2,3 ms  | 2,1–4,0 ms   |
| Em 100 blocos, o pior caso do §10 | 8,6–12,7 ms | 10,9–16,6 ms |

Os valores propostos foram mantidos:

- **100 ids e 8 KiB:** um lote cheio ocupa cerca de 4 KiB, metade do limite, e o pior caso continua
  curto;
- **60 por minuto:** a janela de 2 s gasta no máximo 30 por conversa aberta. O resto cobre troca de
  conversa, outra aba e o flush de saída;
- **1.000 pendentes:** saem em 10 lotes, cerca de 20 s, sem estourar a taxa.

São medidas de uma máquina local, sem carga concorrente de produção. A carga realista é da #1232.

### 6.7 Custo da policy e do contexto de acesso

Medido em 30/12/2026, em PostgreSQL 16.10 local com o schema completo: 5.000 usuários, 500
canais, 20.000 DMs e um leitor com 400 canais e 400 DMs visíveis. "Muitas marcas" é o pior caso:
uma marca em cada escopo possível, 125.501 linhas. Valores p50, em ms.

| Operação                                    | Uma marca | Muitas marcas |
| ------------------------------------------- | --------- | ------------- |
| Sidebar: estado de leitura, que já existia  | 70        | 73            |
| Sidebar: contextos de 800 conversas         | 15        | 60            |
| Gravar 1 id em canal, antes / depois        | 3,3 / 3,7 | 3,3 / 4,6     |
| Gravar 100 ids em canal, antes / depois     | 4,1 / 4,4 | 5,6 / 4,4     |
| Gravar 1 id em DM direta, antes / depois    | 7,0 / 6,7 | 6,8 / 6,8     |
| Gravar 100 ids em DM direta, antes / depois | 14,6/14,6 | 14,1 / 14,7   |

- **Gravação:** a diferença fica dentro da variação da medida. As cinco marcas são lidas pela
  chave primária.
- **Sidebar:** uma consulta a mais, só com a capability ligada. Lê duas marcas por conversa, pela
  chave primária. Desligada, não há consulta alguma.
- **JIT.** A subida de 15 para 60 ms é compilação JIT do PostgreSQL, que o custo estimado passa a
  acionar. Com `jit=off`, são 17 e 23 ms, e o estado de leitura cai de 70 para 20 ms. Rever essa
  configuração é assunto da operação e não foi feito aqui.

São medidas de comparação em uma máquina de desenvolvimento, não uma previsão de produção.

## 7. Autorização e membership (D-2)

### 7.1 Modelo M4 (A-4)

**Aprovado, sem histórico completo de períodos.** Cada bit é gravado no statement que
comprovou o acesso. A elegibilidade histórica já está no dado, e não é reconstruída depois.

| Modelo                            | I-1 preservar | I-2 lacunas | I-3 histórico ≠ atual | I-4 intervalo ≠ evidência | Custo                                                                        |
| --------------------------------- | ------------- | ----------- | --------------------- | ------------------------- | ---------------------------------------------------------------------------- |
| M3, períodos com cursor congelado | Sim           | Só com D-1  | Sim                   | Só com D-1                | Registro de períodos que não existe, em todos os caminhos de entrada e saída |
| **M4, exposição por mensagem**    | Sim           | Sim         | Sim                   | Sim                       | Tabela do §5 e contexto de acesso (§7.2)                                     |

Com exposição por mensagem, M3 acrescentaria períodos sem mudar nenhuma contagem. O item
4 do ADR §8.4, que pede um registro de períodos, fica dispensado por A-4. Ele voltaria a ser
preciso para "Lido por todos", fora de escopo no #687 §22.

| Situação                                     | Registrar agora                       | O que já foi registrado                  |
| -------------------------------------------- | ------------------------------------- | ---------------------------------------- |
| Canal público, inclusive sem linha de membro | Sim, por papel. Guest só com linha    | Mantido                                  |
| Canal geral                                  | Igual ao público. Não há saída        | Mantido                                  |
| Canal privado                                | Só com `channel_members`              | Mantido                                  |
| DM e grupo                                   | Só com `dm_members` ativo             | Mantido                                  |
| Saída ou remoção administrativa              | Não: `404`                            | Mantido                                  |
| Conta ou workspace suspenso                  | Não: `404` ou sessão recusada         | Mantido                                  |
| Reentrada                                    | Sim, só o que for exibido depois dela | Somado ao período anterior               |
| Histórico anterior à entrada                 | Sim, se for acessível e exibido       | —                                        |
| Mensagens enviadas durante a ausência        | Só quando exibidas depois da volta    | Nada é inferido                          |
| Acesso revogado durante a escrita            | Vale o snapshot do statement (H3)     | O que ele gravou permanece: havia acesso |

Todas as linhas supõem que a policy permite receipts naquele tipo de conversa (§8).

### 7.2 Pendências e reentrada: contexto de acesso

**O problema.** O leitor vê mensagens, fica offline, é removido e depois readmitido. Ao
voltar, o navegador envia o que tinha guardado. O acesso atual é válido, mas não é o acesso
sob o qual a exposição ocorreu. O navegador pode nunca ter sabido da remoção, então conferir
só a membership atual aceitaria a pendência.

**Mecanismo (T-1, aprovado e implementado).** O servidor emite um **contexto de acesso** opaco por
conversa e leitor. O cliente o anexa a cada exposição no momento em que ela se completa. O servidor
recalcula o contexto no statement da gravação e só grava se for igual.

| Componente          | Muda quando                                                                                                                                   |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Leitor na conversa  | Perde a linha em `channel_members`, ou muda o estado dela em `dm_members`                                                                     |
| Leitor no workspace | `workspace_members` muda de status ou de papel, ou a linha é apagada. Um guest perde o alcance dos canais públicos                            |
| Conversa            | É arquivada, muda de tipo ou de workspace, ou é apagada                                                                                       |
| Workspace           | É desativado, ou a policy de receipts muda                                                                                                    |
| Conta               | `auth.users` muda de status ou `deleted_at`. Acrescentado na implementação: SQL operacional pode suspender uma conta sem revogar suas sessões |
| Sessão              | Muda o `sid` do token. A gravação também exige que a sessão esteja ativa                                                                      |

Os cinco primeiros vêm de `chat.access_marks` (migration 000087): um valor aleatório por escopo,
trocado por trigger. Sem linha, vale "nunca revogado", exceto no workspace: ele sempre tem marca,
e sem ela não há contexto.

- **O que o cliente recebe.** Um SHA-256 em hexadecimal sobre leitor, sessão, workspace, conversa,
  tipo e marcas. Não revela nenhum deles, e a marca do workspace impede que alguém o calcule fora
  do servidor. É opaco: o cliente só guarda, compara e devolve.
- **Não é um histórico de períodos.** Guarda só a última marca, sem datas, motivos ou
  contagem de saídas. É no máximo uma linha por escopo, e nenhuma leitura cria linhas.
- **Valor aleatório, não contador nem data.** Um relógio não distinguiria com segurança duas
  mudanças próximas, e um contador repetiria valores depois de um restore.
- **Gravada por trigger, na transação que revoga.** As revogações partem do chat-service, do
  admin-service e de SQL operacional. Durante o blue/green, uma release antiga também revoga
  sem conhecer a marca.
- **Locks.** Cada marca pertence a uma linha que a transação já travou ao alterá-la, então os
  triggers não criam ordem nova entre transações. Os testes cruzam revogações e gravações.
- **Permissões.** A função é `SECURITY DEFINER`. `nchat_app` lê as marcas e não as altera.
- **Por que não reaproveitar `joined_at`.** Ele não muda na reativação por menção, não existe
  em canal público e não registra suspensão.

**Restore.** Um restore, um PITR ou um snapshot traz de volta as marcas da época, e um contexto
emitido então voltaria a valer. Depois deles, e de um `TRUNCATE` ou de manutenção com os triggers
desligados, é obrigatório rodar `scripts/db/invalidate-exposure-contexts.sql` antes de abrir o
tráfego. O script troca a marca de todos os workspaces e não toca em receipts (runbook, §3b.7.3).

**Quem emite.** Só uma resposta que acabou de autorizar o leitor: a linha da sidebar, no campo
`exposure_context`. Ele falta quando a capability está desligada, o gate está fechado, a pessoa não
consta como avisada ou a policy não permite receipts ali (§13). Se isso não puder ser conferido, a
sidebar é servida sem ele. Sem o campo, o cliente não coleta.

| Situação                                          | Resultado                                                                      |
| ------------------------------------------------- | ------------------------------------------------------------------------------ |
| Revogação e reentrada com o cliente offline       | A marca mudou. A pendência é recusada, sem que o cliente precise saber por quê |
| Evento de revogação perdido                       | Igual. Nenhum evento participa da decisão                                      |
| Exposição de conteúdo em cache durante a ausência | Usa o contexto antigo: recusada                                                |
| Troca de sessão ou de usuário na mesma aba        | O `sid` mudou: recusada. O cliente também apaga as pendências ao fim da sessão |
| Policy desativada e reativada                     | A marca do workspace mudou: a pendência anterior é recusada                    |
| Pendência sem revogação no intervalo              | O contexto é o mesmo: aceita                                                   |
| Conversa ainda na tela depois da reentrada        | O cliente recebe o contexto novo e observa de novo, com outros 500 ms          |

**Regra do cliente:** uma exposição nunca troca de contexto. Um contexto novo descarta as
pendências do anterior; reetiquetá-las anularia a proteção.

**Limites.**

- Um cliente modificado pode buscar o contexto novo e mentir. Ele já pode declarar qualquer
  exposição, então assinar o contexto não acrescentaria garantia.
- Uma marca trocada sem necessidade só causa sub-reporte.
- Uma gravação cujo snapshot é anterior ao commit da revogação ainda pode terminar (H3). Ela
  tinha acesso. O mesmo vale para a policy, e o caso está em T-2.

Os casos acima estão em `access_context_postgres_test.go` (banco) e em
`exposure_eligibility_postgres_test.go` (sidebar, endpoint e banco), em PostgreSQL 16 e 18. O custo está no
§6.7. O comportamento do cliente está no §9.3.

## 8. Policy e privacidade (A-7, A-8, A-9)

### 8.1 Policy aprovada

Por workspace. O padrão é **Desativados**, inclusive para os workspaces existentes.

| Modo                 | DM direta | Grupo | Canal |
| -------------------- | --------- | ----- | ----- |
| Desativados (padrão) | Não       | Não   | Não   |
| Apenas DMs           | Sim       | Não   | Não   |
| DMs e grupos         | Sim       | Sim   | Não   |
| DMs, grupos e canais | Sim       | Sim   | Sim   |

| Pergunta                   | Regra aprovada                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------ |
| Quem registra exposição    | Quem pode ler a conversa agora, sob contexto válido, se a policy permitir                        |
| Quem permanece na contagem | Quem tem o bit, exceto o autor. A membership atual não entra. Conta excluída definitivamente sai |
| Quem consulta a contagem   | Só o autor da mensagem, com acesso atual, se a policy permitir                                   |
| Quem consulta os nomes     | O mesmo autor. Em grupos e canais, só com a lista nominal ligada, que vem **desligada**          |

- **DM direta:** o receipt identifica o leitor por natureza. A chave da lista nominal não muda
  isso, e o texto da administração precisa dizê-lo.
- **Grupos pequenos:** a contagem pode permitir deduzir quem leu, mesmo sem nomes. O aviso
  deve mencionar o fato.
- **Ex-membros:** continuam contados. A identidade fica restrita; a forma de apresentar a
  diferença entre contagem e lista é T-7.

### 8.2 A mesma policy nos dois lados

| Momento    | Aplicação                                                                                                  |
| ---------- | ---------------------------------------------------------------------------------------------------------- |
| Observação | Sem `exposure_context`, o cliente não coleta nem guarda pendências                                         |
| Gravação   | O statement confere a policy atual e o contexto. É a barreira que vale: o cliente pode estar desatualizado |
| Consulta   | #1224 e #1225 conferem a policy no statement que conta ou lista                                            |

| Transição                   | O que acontece                                                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Desativar ou reduzir o modo | Coleta e consulta param nos tipos afetados. As pendências perdem a validade. As exposições gravadas ficam, sem poder ser consultadas |
| Reativar ou ampliar         | Vale para exposições novas. As históricas válidas voltam a ser consultáveis. O intervalo desligado não é preenchido                  |
| Ligar a lista nominal       | Revela nomes de leituras já registradas, feitas sob outra expectativa. Exige aviso antes (T-6)                                       |

**Onde fica (T-4, aprovada e implementada).** Em `chat.workspaces`, colunas `read_receipts_mode` e
`read_receipts_reader_names`. O admin-service administra (`/api/admin/policies/read-receipts`), com
`admin.security.read` e `admin.security.manage`, e audita o valor anterior e o novo. Nenhum serviço guarda
cópia para decidir: a gravação lê a linha. Administrar a policy não dá acesso a receipts, e nenhuma rota
administrativa os devolve. A autorização da consulta está no §8.5.

Desativar não apaga. Quem precisar apagar usa os caminhos do §8.3.

### 8.3 Exclusão e retenção

| Evento                             | Tratamento                                                                                                                         |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Exclusão definitiva de conta (A-7) | Remove todas as exposições **feitas por** aquela conta, com os horários. As contagens de mensagens ainda ativas podem **diminuir** |
| Suspensão, bloqueio ou saída       | Não é exclusão. Nada é removido                                                                                                    |
| Exclusão definitiva de conversa    | Remove as exposições em cascata. Arquivar não exclui                                                                               |
| Exclusão de mensagem               | Hoje é lógica. O receipt deixa de ser consultável; o bit fica até o fim da conversa (T-8)                                          |
| Retenção (A-8)                     | A vida da conversa, sem prazo próprio e sem descarte por espaço, respeitadas as exclusões acima                                    |

As cascatas das FKs e o status da mensagem já cumprem A-8 e T-8. Nenhum mecanismo de retenção foi
acrescentado; os testes os comprovam.

**A exclusão definitiva de conta não existe hoje no repositório.** `auth.users` tem `deleted_at` e
`anonymized_at`, mas nenhum serviço os grava. A #1226 entrega a **remoção** (P4): uma operação interna,
sem rota pública ou administrativa, para o fluxo futuro chamar.

#### Contrato para o fluxo de exclusão de contas

1. **Encerrar o acesso.** Revogar as sessões e gravar a exclusão definitiva, com commit: a linha de
   `auth.users` apagada, **ou** `status = 'deleted'` com `deleted_at` **e** `anonymized_at`. Só
   `deleted_at` é a exclusão reversível, e a remoção a recusa, como recusa conta ativa ou suspensa
   (SQLSTATE `55000`). O trigger da 000087 invalida os contextos na mesma transação.
2. **Remover.** `service.ExposureRemover.Remove(ctx, userID)`, no chat-service, apaga em lotes de 500
   linhas, um commit por lote, em **todos** os workspaces. Só aquele leitor é afetado.
3. **Confirmar.** `Remove` só devolve `nil` depois de conferir que não sobrou linha. Com
   `ErrExposureRemovalIncomplete`, ou qualquer outro erro, chamar de novo: o que saiu não volta, e a
   operação continua de onde parou. O fluxo não pode dar a exclusão por concluída antes do `nil`.
4. **Depois de um restore,** repetir a remoção de cada conta excluída desde o backup e invalidar os
   contextos (runbook, §3b.7.3). Backups têm prazo próprio e não são reescritos. O registro de quais
   contas foram excluídas precisa sobreviver ao restore, e isso cabe àquele fluxo. A abertura do gate
   recusa exposições de contas que o banco sabe excluídas, e não enxerga as que o restore esqueceu.

O fluxo deve ficar no auth-service, que não importa pacotes internos do chat-service. A remoção em si é
a função `chat.remove_deleted_account_exposures(user_id, limite)`, com as mesmas garantias para
qualquer chamador. O sinal agregado sai só do chat-service.

#### Barreira contra gravação tardia

Uma gravação é autorizada pelo snapshot do seu statement (T-2). Autorizada antes da exclusão, ela
poderia inserir depois de a remoção não achar mais nada. Conferir ao final não basta: a gravação pode
terminar depois da conferência. Os dois lados se encontram num advisory lock transacional **daquele
leitor**:

| Lado                               | Lock          | Em seguida                                                                            |
| ---------------------------------- | ------------- | ------------------------------------------------------------------------------------- |
| Gravação (trigger `BEFORE INSERT`) | Compartilhado | Relê a conta com um snapshot posterior ao lock. Excluída: não grava, e responde `204` |
| Remoção, a cada lote               | Exclusivo     | Confere a conta e apaga                                                               |

- **Quem chegou antes termina antes:** a remoção espera a gravação e apaga o que ela gravou. **Quem
  chega depois** vê a conta excluída e não grava. Não há terceira ordem.
- **Vale para qualquer escritor,** inclusive uma release antiga e SQL manual, porque está no banco. As
  duas funções recusam isolamento diferente de `READ COMMITTED`, em que a releitura usaria o snapshot
  velho.
- **Não bloqueia os demais.** O lock é por leitor. Gravações do mesmo leitor não esperam umas pelas
  outras.
- **Ordem de locks:** o do leitor, depois as linhas. A exclusão de uma conversa trava as linhas em outra
  ordem, então a remoção pula as que ela segura (`SKIP LOCKED`) em vez de esperar.

**Efeitos.** Enquanto os lotes correm, as contagens descem aos poucos. Cada lote confirmado sinaliza as
conversas afetadas, sem dizer de quem; se o processo cair entre o commit e o sinal, ele se perde, e
quem consulta precisa reconciliar (§12). `CHAT_READ_COUNTS_INVALIDATION_ENABLED` segue desligada.

#### Custo medido (31/12/2026)

500.000 linhas (500 leitores em 1.000 canais), quatro conexões, 40.000 gravações por medida, sem flush
síncrono, em contêineres locais. O texto é o do upsert do store, sem o CTE de autorização, que
diluiria a diferença. Faixas são rodadas repetidas. Compara versões do schema, não prevê produção.

| Gravação                 | PostgreSQL | Sem a 000088   | Com índice e barreira | WAL por gravação   |
| ------------------------ | ---------- | -------------- | --------------------- | ------------------ |
| Mais um bit num bloco    | 16.10      | 2,05 a 2,21 ms | 2,26 a 2,35 ms        | 1.760 bytes, igual |
| Primeiro bit de um bloco | 16.10      | 2,51 a 2,52 ms | 3,01 ms (uma rodada)  | 656 → 812 bytes    |
| Mais um bit num bloco    | 18.6       | 0,56 a 0,58 ms | 0,66 a 0,67 ms        | 1.760 bytes, igual |
| Primeiro bit de um bloco | 18.6       | 0,70 a 0,72 ms | 0,81 a 0,85 ms        | 660 → 820 bytes    |

- **Quase todo o tempo é da barreira.** O índice sozinho fica dentro da variação e só custa WAL quando a
  linha nasce, porque `user_id` não muda.
- **Armazenamento:** 3,7 MB, cerca de 7,4 bytes por linha: 10% a mais de índices e 3% a mais no total.
- **Construção com 500.000 linhas:** 0,45 s no 16 e 0,23 s no 18. Hoje a tabela está vazia.
- **Remoção:** 6 a 12 ms por lote de 500. Sem o índice, um lote leva 20 a 23 ms e percorre a tabela, o
  que cresce com ela.

### 8.4 Aviso antes da coleta (T-6)

**Aprovado e ainda não divulgado.** O texto, a divulgação com 7 dias corridos de antecedência, o
registro e a verificação estão em
[`read-receipt-notice-1226.md`](../runbooks/read-receipt-notice-1226.md). Não há ciência individual.

- **Registro:** um evento na trilha administrativa que já existe, com versão, workspace, escopo, data,
  canal e responsável. Sem tabela nem tela novas.
- **Verificação:** `scripts/db/verify-read-receipt-notice.sql` falha se algum workspace tem policy sem
  aviso com aquele escopo há 7 dias, **inclusive policies gravadas antes** de a coleta existir.
- **Uma regra só:** `chat.read_receipt_notice_covers` (000089) decide se há aviso válido. O verificador,
  a mudança de policy e a abertura do gate perguntam a ela. Um registro malformado não vale como aviso.
- **Ampliar com a coleta ligada:** um trigger recusa, na transação que grava, aumentar o alcance ou ligar
  nomes sem aviso válido. Vale para o `PATCH`, que responde `409`, e para SQL. Reduzir e desligar sempre
  passam. A mudança e a abertura do gate disputam o mesmo lock, então nenhuma ignora a outra. Com o gate
  fechado, configurar com antecedência continua permitido, e quem julga é a abertura.
- **Quem foi avisado:** só é coletado quem consta em `chat.read_receipt_informed`, com um escopo que
  cubra a policy **atual**. A única entrada é um registro administrativo que nomeia os destinatários de
  uma versão já registrada naquele workspace. O registro do aviso não marca ninguém, porque ser membro
  quando ele é feito não prova que a pessoa foi alcançada: ela podia estar suspensa, ou nem existir. Criar
  ou reativar a conta, entrar por SSO, ser convidado ou abrir o NChat também não prova, e ninguém precisa
  confirmar nada. Quem não consta usa o NChat normalmente e não gera exposição.

### 8.5 Autorização das consultas (P6)

`storage.ReceiptCTEs(targetType)` devolve a cláusula `WITH` de que toda consulta de receipts parte. A
#1224 e a #1225 acrescentam a ela o seu `SELECT`, então a resposta e a autorização saem do mesmo
snapshot. Não há endpoint, lote, paginação nem ordem entre respostas (D-6).

Parâmetros: `$1` workspace e `$2` autor, da sessão autenticada; `$3` conversa; `$4` ids; `$5` sessão.

| CTE                    | Contém                                                                                                                                        |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `authorized`           | Uma linha se o autor lê a conversa agora. Vazia: `404`, como nas demais rotas                                                                 |
| `receipt_conversation` | Uma linha se a policy permite receipts naquele tipo e a sessão está ativa. `named` diz se leitores podem ser identificados                    |
| `receipt_messages`     | Dos ids pedidos, só mensagens daquela conversa, ativas, `kind = 'user'`, com sequência e **do próprio autor**. As outras somem sem explicação |
| `receipt_exposures`    | Quem viu cada uma, só pelos bits, sem o autor. **É o que se conta**: inclui quem saiu ou foi suspenso                                         |
| `receipt_readers`      | Os mesmos, com nome e avatar. **É o que se lista**: vazia sem `named`, e sem quem não lê a conversa agora ou não tem conta ativa (T-7)        |

- **Contagem e lista podem divergir.** "3 leram", com dois nomes, é o resultado esperado de T-7. A #1225
  apresenta a diferença sem dizer quem falta.
- **Acesso do leitor:** a mesma regra do acesso do autor. Em canal público, um membro sem linha é
  nomeado; um guest sem linha, não.
- **DM direta:** o receipt identifica o leitor mesmo com a lista nominal desligada, e é o único caso com
  `exposed_min`.
- **Papel não conta.** Nenhum papel de workspace ou permissão administrativa é consultado: quem não é o
  autor recebe vazio.
- **Identidade.** `receipt_readers` não tem e-mail, sessão nem IP. `reader_id` existe para ordenar,
  deduplicar e paginar **no servidor**: não pode ir para a resposta.
- **Cabe a quem consulta:** limitar os ids de `$4`, não derivar nada do cursor e não guardar a resposta
  além da policy que a permitiu.

## 9. Protocolo

```http
POST /api/chat/channels/{channelID}/exposures
POST /api/chat/dm/{conversationID}/exposures

{ "exposure_context": "<opaco>", "message_ids": ["<uuid>", "…"] }     → 204 No Content
```

### 9.1 Por que não estender `POST …/read`

| Critério                                 | Campo novo em `/read`                                                                | Operação própria                                              |
| ---------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| Pod anterior à #1218 e corpo sem tamanho | Ignora o corpo, faz **mark-all** e responde `200` (SEC-02)                           | Rota inexistente: `404`. Nenhum efeito                        |
| Pod antigo com tamanho conhecido         | `400`, e o avanço do cursor na mesma request se perde                                | `404`. O cursor segue por `/read`                             |
| Só exposição, sem avançar o cursor       | Sem `last_read_message_id`, o contrato atual significa "ler tudo"                    | Caso normal                                                   |
| `unread_epoch`                           | Uma época antiga recusa a leitura. A exposição ocorreu e não pode ser recusada junto | Não participa                                                 |
| Requests                                 | Uma                                                                                  | Uma a mais por janela, com cadência mais lenta                |
| Fonte de verdade                         | Uma                                                                                  | Uma: as operações gravam fatos distintos em lugares distintos |

A semântica é outra (conjunto, e não posição) e a compatibilidade é melhor. **O endpoint
independente está aprovado (A-2)** e é uma exceção registrada ao ADR §4. O campo
`exposure_context` faz parte de T-1.

### 9.2 Regras do servidor

Implementadas na E3 (`exposure_handler.go`). Contrato completo em
[`chat-conversation-read-state.md`](../api/chat-conversation-read-state.md#individual-exposures-post-exposures-issue-1364-off-by-default).

| Tema               | Regra                                                                                                                                                     |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Entrada            | O contexto e os ids. Intervalo ou sequência é campo desconhecido: `400`. Mesmo decoder estrito da #1218                                                   |
| Tamanho            | 1 a 100 ids e 8 KiB. Acima disso, `400` para o lote inteiro: nunca aceitar parte em silêncio                                                              |
| Taxa               | 60 por minuto, por usuário e réplica, em orçamento separado do `/read`. `429` com `Retry-After`                                                           |
| Identidade         | Usuário da sessão, workspace do servidor. O corpo não os informa                                                                                          |
| Autorização        | No mesmo statement da gravação. Conversa inexistente, alheia ou sem acesso: o mesmo `404`                                                                 |
| Contexto ou policy | Com acesso, mas contexto ausente, diferente do atual ou policy que não permite: `409`, e nada é gravado. O cliente relê a sidebar uma vez                 |
| Id não elegível    | De outra conversa, inexistente, próprio, de sistema, excluído ou sem `message_seq`: ignorado sem aviso. Uma exclusão concorrente não pode derrubar o lote |
| Resposta           | Sem corpo. Informar quantos ids valeram serviria para sondar ids                                                                                          |
| Retry e duplicata  | Seguros: a união é idempotente                                                                                                                            |
| Observabilidade    | `chat_message_exposure_requests_total{result}`, abaixo. Sem usuário, conversa ou mensagem em rótulos e logs                                               |

`result` é `recorded` (gravou ao menos uma exposição nova), `unchanged` (nada novo: duplicata ou
ids não elegíveis), `denied` (`404`), `stale` (`409`), `invalid` (`400`), `rate_limited` ou `error`.
**A quantidade de bits novos e a de ids ignorados não são medidas.** O statement responde só se
houve algo novo, que é o que a E6 precisa, e contá-los exigiria trabalho feito apenas para a métrica.

### 9.3 Regras do cliente

Implementadas na E5 (`exposureWriter.ts`), num writer separado do cursor cumulativo.

- Coleta um conjunto por conversa e **contexto**, sem repetidos, e envia a cada 2 s em lotes de até
  100, com no máximo uma request em voo por conversa. Receipts toleram atraso maior que o cursor.
- **Saída da página:** `pagehide` e aba oculta enviam o que falta por `keepalive`, em até 8 requests
  (cerca de 32 KB, abaixo da cota de 64 KB dos navegadores). O resto fica guardado.
- **Pendências** ficam em `sessionStorage`, por usuário, workspace, conversa e contexto. Depois de
  recarregar, reconectar, voltar a ficar online ou sair do bfcache, nada sai até uma sidebar pedida
  **depois** disso confirmar o mesmo contexto. Fim ou troca da sessão apaga tudo.
- **Rede, `401`, `408` e `5xx`:** mantém o conjunto e repete com backoff, cinco vezes. Depois espera
  um evento novo: outra sidebar ou outra exposição.
- **`429`:** nenhuma conversa envia até o `Retry-After` passar, porque o orçamento é do usuário. Sem
  o cabeçalho, 60 s. A espera sobrevive a um reload.
- **`404` e `409`:** descarta as pendências daquele contexto, para de usá-lo até o fim da página e
  relê a sidebar uma vez. Um contexto novo recomeça a observar; o que foi recusado não é reenviado.
- **`400` e outros `4xx` permanentes:** descarta o lote, com um aviso no console sem ids.
- **Tetos:** 1.000 ids pendentes por conversa e 5.000 na aba (cerca de 200 KB). No teto, os ids são
  recusados de forma explícita, com um aviso no console, e a mensagem volta a ser candidata quando
  for exibida de novo. Não há métrica disso no servidor.

**Mistura de versões.** Um `404` de um pod sem a rota, ou com a capability desligada, tem o mesmo
efeito do `404` por falta de acesso: a aba deixa de registrar sob aquele contexto até recarregar.
Sub-reporta, não fabrica. É mais uma razão para ligar a capability só com todos os slots na release
nova (§13).

Uma exposição ainda não enviada quando o acesso termina se perde. É sub-reporte aceito: não
há como autorizá-la depois. **Se o leitor voltar, a pendência antiga continua recusada**
(§7.2). A mensagem só conta se for exibida de novo.

## 10. Limites de recursos

| Recurso               | Limite                                    | Ao atingir                                                      |
| --------------------- | ----------------------------------------- | --------------------------------------------------------------- |
| Linha de um bloco     | Cerca de 117 bytes, ou 1,2 KB com horário | Não há o que atingir                                            |
| Blocos por request    | 100, no pior caso de um id por bloco      | Coberto pelo limite de ids                                      |
| Ids, corpo e taxa     | §9.2                                      | Recusa explícita                                                |
| Pendências no cliente | §9.3                                      | Recusa explícita, com aviso no console                          |
| Tabela inteira        | **Sem teto.** Cresce como no §5.1         | Alerta operacional de tamanho. Nenhum descarte automático (I-1) |

Retenção segue a privacidade, não o espaço (§8.3).

## 11. D-5: corte

A tabela nasce vazia e só recebe escritas feitas com a capability ligada. Não há migration
de dados, seeding ou conversão. Não é preciso guardar a data do corte.

| Caso                                                | Resultado                                                                                 |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Mensagem vista **antes** do corte                   | Sem receipt, para sempre, a menos que seja vista de novo                                  |
| Mensagem **criada** antes do corte e exibida depois | Gera receipt. É uma exposição nova e real (A-5). O horário, em DM direta, é o do registro |
| Mensagem sem `message_seq`                          | Não pode ser registrada. O gate exige backfill completo                                   |

O "corte" de um workspace é o momento em que a policy dele passa a permitir a coleta, e não só
a ativação da capability.

## 12. D-6 e requisitos para a #1224

**D-6 continua pendente** e pertence à #1224.

| Mudança                              | Efeito na contagem de uma mensagem ativa | Emite sinal hoje?               |
| ------------------------------------ | ---------------------------------------- | ------------------------------- |
| Nova exposição                       | Sobe                                     | Sim, com a capability desligada |
| **Exclusão definitiva de conta**     | **Desce**, lote a lote                   | Preparado, sem chamador         |
| Policy                               | Deixa de poder ser consultada, ou volta  | Preparado, sem chamador         |
| Exclusão da mensagem                 | A mensagem deixa de ter contagem         | Evento da própria mensagem      |
| Entrada, saída, suspensão, reentrada | Nenhum                                   | Não precisa                     |

**A contagem não é monotônica.** Uma conta excluída reduz contagens de mensagens que continuam
ativas, e uma mudança de policy invalida respostas anteriores. Portanto:

- `max()` entre duas respostas pode manter para sempre um leitor removido;
- um timestamp não ordena transações concorrentes;
- um contador local do cliente ordena as requests dele, e não o estado do servidor;
- um contador movido só por novas exposições não registra exclusão nem policy.

Nenhum deles é aprovado como solução geral. A invalidação também não basta: é um sinal que
pode se perder.

**O que o modelo oferece.** Mensagens, autoria, status, policy e exposições saem de um único
`SELECT`, logo de um único snapshot MVCC. Isso torna **cada resposta** consistente, mas não
ordena duas respostas entre si. Essa ordem é o que D-6 precisa decidir.

**Requisitos que a #1224 herda:**

1. `InvalidateReadCounts` parte da gravação que criou bits, da remoção por exclusão de conta e
   da mudança de policy. O avanço do cursor já não o aciona, e a primeira origem está pronta em
   `ExposureRecorder` (E6): só sinaliza depois do commit e se houve bit novo. A da policy está
   preparada em `ReceiptPolicyWatcher`, que compara a policy gravada com a última vista e sinaliza as
   conversas afetadas, sem leitor nem nome; nada o executa. A da exclusão de conta está preparada em
   `ExposureRemover` (P4), que sinaliza cada lote confirmado; o fluxo que a chamaria não existe.
2. Só mensagens da conversa, ativas, `kind = 'user'` e **do próprio solicitante**.
3. Lote com teto, uma query, sem N+1, com acesso e policy no mesmo statement: partir de `ReceiptCTEs`
   (§8.5).
4. `read_seq` não entra na contagem. A membership atual só entra na autorização.
5. A resposta pode ser menor que a anterior, e o cliente precisa aceitá-la quando for a mais nova.
6. Contagem zero não é exibida (#687 §2).

## 13. Rollout e rollback

| Fase                      | O que muda                                                           | Condição para avançar                                             |
| ------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------- |
| 1. Expandir               | Tabela de exposição, policy (Desativados) e marcas com seus triggers | Migrations aplicadas; triggers ativos antes de qualquer coleta    |
| 2. Código inativo         | Rota responde `404` com `CHAT_MESSAGE_EXPOSURE_ENABLED` desligada    | Todos os slots, **inclusive o alvo de rollback**, na release nova |
| 3. Coletar em `nchat-dev` | A capability liga. Só coleta o workspace cuja policy permitir        | **Gate de coleta**, abaixo                                        |
| 4. Consumir               | #1224 e demais                                                       | §16                                                               |
| 5. Produção               | Aprovação própria                                                    | #1373 e #1374 resolvidas, #1232 medida                            |

**Gate de coleta.** Todos os itens, sem exceção:

- policy e administração da #1226 disponíveis, com padrão Desativados;
- contexto de acesso (T-1) aprovado, implementado e testado nos casos do §7.2;
- aviso divulgado há 7 dias ou mais em cada workspace com policy, registrado e conferido pelo
  verificador (§8.4). **Não feito**;
- ampliação da policy e lista nominal recusadas sem aviso válido, e contas novas fora da coleta até
  serem avisadas (§8.4). Implementado;
- 000088 aplicada, e o fluxo de exclusão definitiva, se existir, chamando a remoção (§8.3);
- sequência ativa e zero `message_seq` nula;
- nenhum slot anterior à release nova.

**O gate fica no banco (E7, migration 000089).** `chat.exposure_gate` nasce fechado e só abre por
`scripts/db/open-exposure-collection.sql`, com a referência da aprovação e as releases provadas, se
nenhuma condição faltar. Assim ele vale para todos os slots, releases e serviços ao mesmo tempo, e nem
uma configuração nem um deploy o contornam. A sequência é conferida pela verificação oficial da #1216, e
não por outra. O banco não vê os Deployments: quem prova os slots é `message-exposure.sh`, em produção,
ou o operador. Procedimento, parada e restore: [runbook da
E7](../runbooks/read-exposure-rollout-1364.md).

A capability, o gate e a policy são chaves diferentes. A primeira diz que o processo pode tentar. O
segundo, também da operação, diz que as condições foram cumpridas. A terceira é do workspace e diz que a
coleta é permitida. **As três precisam permitir**, e a pessoa precisa ter sido avisada.

- **Custo.** Duas consultas por requisição, avaliadas uma vez, e não por conversa: cerca de 17 µs e 15 µs
  em PostgreSQL 18, na máquina de desenvolvimento.

- **Mistura de versões.** Um pod antigo não conhece a tabela, não grava nela e responde `404` à
  rota. Uma revogação feita por ele troca a marca, porque o trigger está no banco.
- **#1221 e #1222.** O gate exige `message_seq` completa, mas não que o unread já use a
  sequência. `CHAT_READ_COUNTS_INVALIDATION_ENABLED` só liga na fase 4.
- **SEC-02.** O piso #1218 continua valendo para `/read`. A rota nova não o agrava.
- **Rollback.** Fechar o gate interrompe a coleta na hora, sem reiniciar, e desligar a capability a
  completa. Os dados são preservados; o intervalo fica sub-reportado. Abas abertas recebem `404`, descartam o que tinham e param. Voltar só a aplicação é seguro, com os triggers no lugar.
- **Downs.** O da tabela de exposição destrói receipts e deve recusar rodar com linhas, como o
  da 000084: é o que faz o da 000086. O das marcas e da policy (000087) recusa enquanto algum workspace
  permitir receipts, e a operação confere que a capability está desligada. Ele não apaga exposições. O da 000088 retira o índice, a
  remoção e a barreira, sem tocar em exposições, e exige a capability desligada. O da 000089 recusa com o gate aberto. Os da 000078 e 000079 ficam proibidos (§5.4).

`CHAT_MESSAGE_EXPOSURE_ENABLED` existe desde P2, desligada por padrão e em todos os ambientes.
Ela abre as duas metades juntas: a sidebar anuncia `exposure_context` e as rotas do §9 existem.
**Não deve ser ligada antes do gate.** Ligada sozinha, não coleta nada.

## 14. Decisões

Aprovadas pelo responsável de Produto em 30/12/2026. Aprovar não significa implementar.

| Id  | Decisão aprovada                                                                                  | Implementa    |
| --- | ------------------------------------------------------------------------------------------------- | ------------- |
| A-1 | Bitmap de 256 bits em **tabela própria**                                                          | #1364         |
| A-2 | **Endpoint independente** `POST …/exposures`                                                      | #1364         |
| A-3 | Horário do primeiro registro no servidor, em minutos, só em DM direta                             | #1364         |
| A-4 | M4 sem histórico completo de períodos, com proteção contra pendências após revogação              | #1226 e #1364 |
| A-5 | Mensagem antiga exposta depois da ativação pode gerar receipt                                     | #1364         |
| A-6 | Exposição contínua mínima de 500 ms                                                               | #1364         |
| A-7 | Remover as evidências de contas excluídas definitivamente, conforme a política de privacidade     | #1226         |
| A-8 | Retenção pela vida da conversa, respeitando exclusão e privacidade                                | #1226         |
| A-9 | Policy por workspace, desativada por padrão; lista nominal restrita; coleta condicionada à policy | #1226         |

### 14.1 Detalhes técnicos

T-1, T-2 e T-4 foram aprovadas em 30/12/2026, e T-5 a T-8 em 31/12/2026, nas issues. T-9 foi calibrado
na E3 e na E5. Só T-3 (D-6) segue sem proposta.

| Id  | Detalhe                                                                                                                    | Proposta                                                                                         | Resolve | Bloqueia |
| --- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------- | -------- |
| T-1 | **Aprovado.** Contexto de acesso: tabela de marcas, triggers e campo `exposure_context`                                    | §7.2                                                                                             | #1226   | Coleta   |
| T-2 | **Aprovado.** Gravação já iniciada quando a policy é desativada ou o acesso cai. Pode terminar milissegundos depois        | Vale o snapshot, como H3. A alternativa, travar a linha da policy a cada escrita, gera contenção | #1226   | Coleta   |
| T-3 | **D-6:** ordem entre snapshots de contagem                                                                                 | Sem proposta                                                                                     | #1224   | Consulta |
| T-4 | **Aprovado.** Onde guardar a policy e quem a administra                                                                    | Colunas em `chat.workspaces`, como as policies atuais. Administrada pelo admin-service           | #1226   | Coleta   |
| T-5 | **Aprovado e implementado (P4).** Remoção por conta: índice por `user_id`, lotes e barreira por leitor                     | §8.3, com o custo medido. Depende de um fluxo de exclusão que ainda não existe                   | #1226   | Nada     |
| T-6 | **Aprovado; divulgação não feita.** Aviso: texto, canal, 7 dias corridos e registro administrativo, sem ciência individual | §8.4. Falta a divulgação. Os bloqueios da E7 existem                                             | #1226   | Coleta   |
| T-7 | **Aprovado e implementado (P6).** Ex-membros na lista nominal                                                              | Contar sem nomear. §8.5                                                                          | #1226   | Nada     |
| T-8 | **Aprovado; já era o comportamento.** Bits de uma mensagem excluída                                                        | Manter até o fim da conversa, sem consulta                                                       | #1226   | Nada     |
| T-9 | **Calibrado.** 100 ids, 8 KiB, 60 requests por minuto, janela de 2 s, 1.000 pendências por conversa, 5.000 por aba         | §9, com as medidas do §6.8. Rever com a carga da #1232                                           | #1364   | Nada     |

## 15. Plano de implementação

### #1364

**Situação em 31/12/2026.** E1 a E7 implementados e inativos, com as ressalvas abaixo. **Implementar a E7
não cumpre o gate:** faltam a divulgação do aviso, os 7 dias, a autorização e a própria ativação, que
são atos humanos.

- **E2:** a policy, a sessão e o contexto passaram a ser conferidos no statement da gravação (P1 e P2).
- **E3:** testada com o router, a sessão e o store reais em PostgreSQL 16 e 18
  (`message_exposure_endpoint_postgres_test.go`).
- **E4 e E5:** `message-exposure.spec.ts` cobre abertura, rolagem rápida, salto ao fim, deep link,
  foco, troca de conversa, dois dispositivos, offline, reload, revogação com reentrada e marcar como
  não lida, no visual atual e no redesenho. **A API desse E2E é simulada.** O fluxo da tela até o
  banco foi conferido à parte, uma vez, com chat-service e PostgreSQL 18 reais e isolados.
- **Limitação anterior a esta entrega:** numa conversa longa o bastante para ser virtualizada, um deep
  link pode não parar na mensagem pedida, com ou sem exposição. Só conta o que de fato aparece.
- **E7:** §13 e §8.4. `exposure_gate_postgres_test.go` cobre a abertura e cada recusa, o aviso e os seus
  limites, a concorrência entre policy e abertura, quem não foi avisado, o restore e o down.
  `message-exposure-backend.spec.ts` abre o gate com os scripts reais e repete o caso não avisado, a
  ampliação recusada e a parada sem reinício. `postgres-restore-test.sh` restaura um gate aberto.
- **E6:** as origens da policy e da exclusão de conta (P4) estão preparadas, sem ser executadas.

| Item | Entrega                                                                                                    | Depende de  |
| ---- | ---------------------------------------------------------------------------------------------------------- | ----------- |
| E1   | Migration expand-only da tabela, com testes de up, down e recusa do down com linhas                        | —           |
| E2   | Store do bitmap para canal, DM direta e grupo, com o minuto só em DM direta. Contraexemplos do §6.1 em Go  | E1          |
| E3   | `POST …/exposures`: autorização, decoder, limites, métricas e contrato em `docs/api`. Capability desligada | E2, P1, P2  |
| E4   | Web: exposição contínua de 500 ms. E2E de salto, deep link, rolagem rápida, foco e perda de acesso         | —           |
| E5   | Web: writer idempotente, com pendências por contexto, `409` e retries                                      | E3, E4      |
| E6   | `InvalidateReadCounts` disparado por bits novos, e não pelo cursor. Ainda inativo                          | E2          |
| E7   | Gate de coleta e runbook                                                                                   | E5, P1 a P5 |

### #1226

**Situação em 31/12/2026.** P1 a P6 implementados e inativos, exceto a **divulgação do aviso** (P5),
que é ato humano (§8.4).

- **P3:** `exposure_eligibility_postgres_test.go` percorre sidebar, endpoint e banco em cada revogação,
  com as remoções e a readmissão por menção feitas pelo código do serviço.
  `message-exposure-backend.spec.ts` repete saída e volta, suspensão, policy e remoção no navegador, com
  **chat-service e PostgreSQL reais e descartáveis** (`scripts/testing/message-exposure-e2e.sh`), sem
  canal de tempo real: toda revogação é um evento perdido. O CI não o executa; sem o backend, ele é
  pulado. Só a identidade, do auth-service, e as categorias de canais, que pedem Valkey, são simuladas.
- **P4:** §8.3. Nada chama a remoção.
- **P5:** retenção por cascata, sem mecanismo novo. Aviso no §8.4.
- **P6:** §8.5. Nada consulta.

| Item | Entrega                                                                                                                     | Depende de   |
| ---- | --------------------------------------------------------------------------------------------------------------------------- | ------------ |
| P1   | Policy do workspace, padrão Desativados, administração e auditoria                                                          | T-4          |
| P2   | Contexto de acesso: marcas, triggers, emissão na sidebar e verificação                                                      | T-1, T-2, P1 |
| P3   | Elegibilidade: testes de revogação, suspensão, saída e reentrada em canal, DM e grupo, com cliente offline e release antiga | P2, E3       |
| P4   | Remoção por exclusão definitiva de conta                                                                                    | E1, T-5      |
| P5   | Retenção, exclusão de conversa e aviso aos usuários                                                                         | E1, T-6      |
| P6   | Verificação reutilizável pela #1224 e pela #1225: quem conta, quem consulta e quem vê nomes                                 | P1, T-7      |

### #1224

| Item | Entrega                                                                          | Depende de |
| ---- | -------------------------------------------------------------------------------- | ---------- |
| C1   | Resolução de D-6, com teste de respostas fora de ordem e de contagem que diminui | —          |
| C2   | Consulta batch autorizada                                                        | C1, E2, P6 |
| C3   | Consumo da invalidação agregada                                                  | C2, E6     |
| C4   | Reconciliação de snapshots, inclusive no reconnect                               | C1, C3     |
| C5   | Benchmark de contagens                                                           | C2         |

**Ordem.** E1, E4 e C1 podem começar já, e P1 assim que T-4 for resolvida. Depois vêm P2 e E2, então E3, E5 e P3. **E7, que
permite ligar a coleta, é o último item das duas primeiras issues.** Código da #1364 pode entrar
em `develop` antes da #1226, com a capability desligada, exceto E3, que precisa de P1 e P2.

## 16. Pré-requisitos para desbloquear a #1224

- [x] A-1 a A-9 aprovadas (30/12/2026).
- [ ] A-1 a A-9 registradas nas issues #1364, #1226 e #1224.
- [x] T-1 e T-2 resolvidas (30/12/2026).
- [x] T-7 resolvida (31/12/2026).
- [ ] D-6 decidida (C1). É trabalho da própria #1224 e precede a consulta.
- [ ] E2 e E6 em `develop`, com os contraexemplos passando em PostgreSQL 16 e 18.
- [ ] P1, P2 e P6 em `develop`. P1 e P2 já estão.
- [ ] Contratos da #1221 (ADR §6.2.1, H4). Neste modelo a contagem usa só a `message_seq`
      atribuída, e não o unread por sequência. Se a #1224 pode dispensar o restante, isso precisa
      ser registrado; até lá, o bloqueio vale.

Para **validar** a #1224 em `nchat-dev`, e não para começá-la, faltam ainda o gate de coleta
(§13) e exposições reais coletadas.
