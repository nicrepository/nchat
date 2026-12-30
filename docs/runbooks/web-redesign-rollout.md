# Ativação do redesenho do nChat web

Como o visual novo é ligado para todos e como voltar atrás (issue #1392, épico #1382).

## Como o interruptor funciona

O visual é uma escolha **de cada navegador**, guardada no `localStorage`
(`nchat.appearance.redesign`). **Quem nunca escolheu vê o visual novo**; só o valor `off`
mantém o anterior. Não existe configuração no servidor, e nenhum serviço
sabe qual visual a pessoa usa. Por isso ligar e desligar **não exige mudança de
backend, migration nem reinício**.

| Ação                              | Como                                                        |
| --------------------------------- | ----------------------------------------------------------- |
| Voltar ao anterior                | Perfil → Aparência → Voltar ao anterior, ou `?visual=atual` |
| Usar o novo de novo               | Perfil → Aparência → Usar o visual novo, ou `?visual=novo`  |
| Saber qual está em uso            | `<html data-ui="redesign">` presente = visual novo          |
| Escolher claro, escuro ou sistema | Perfil → Aparência                                          |

Rascunhos, conversas, sessão e avisos são os mesmos nos dois visuais.

`/appearance.js` decide o visual antes da primeira pintura e fica no cache do navegador.
Por isso o `index.html` o pede com uma versão no endereço (`?v=2`): **toda mudança nesse
arquivo precisa de um número novo ali**, senão parte das pessoas continua com o anterior.

## Fases

Cada fase só começa quando a anterior cumpre a condição de saída.

### 1. Desenvolvimento

1. Publicar o `develop` no ambiente de desenvolvimento, como sempre.
2. Quem testa abre `?visual=novo` uma vez em cada navegador.
3. Percorrer o [roteiro manual](#roteiro-manual) em computador, iPhone, Android e iPad.

**Sai da fase quando:** o roteiro passou nos quatro aparelhos e não há problema
crítico ou alto em aberto.

### 2. Grupo pequeno, em produção

> Pulada em 29/12/2026 por decisão do responsável pelo produto, depois do teste da equipe
> no ambiente de desenvolvimento. Os passos ficam aqui como referência.

> Exige aprovação explícita antes de publicar.

1. Publicar a release com o visual **desligado por padrão**. Para quem não usar o link,
   nada muda.
2. Enviar o link com `?visual=novo` ao grupo combinado (sugestão: 5 a 10 pessoas de
   times diferentes, pelo menos duas que usem mais o celular).
3. Acompanhar por cinco dias úteis: relatos do grupo, erros do navegador e tempo de
   abertura da conversa.

**Sai da fase quando:** cinco dias úteis sem problema crítico ou alto.

### 3. Todos

> Exige nova aprovação explícita.

1. Integrar o PR de ativação, que liga o visual novo para quem ainda não escolheu e
   traz a edição de Novidades. Quem escolheu "Voltar ao visual anterior" continua no
   anterior.
2. Publicar a release.
3. Manter o visual anterior disponível por pelo menos uma release.

## Como voltar atrás

| Alcance    | O que fazer                                                             |
| ---------- | ----------------------------------------------------------------------- |
| Uma pessoa | Perfil → Aparência → Voltar ao visual anterior, ou `?visual=atual`      |
| Fase 2     | Pedir ao grupo que use o caminho acima; os demais nunca viram a mudança |
| Fase 3     | Publicar de novo a imagem web anterior, ou reverter o PR de ativação    |

Nenhum desses caminhos mexe em backend ou em dados. O retorno por pessoa é coberto por
`apps/web/e2e/redesign-appearance.spec.ts`, e as suítes completas do navegador rodam nos
dois visuais na CI.

## Roteiro manual

Em cada aparelho, no claro e no escuro:

1. Entrar, abrir um canal, uma pessoa e um grupo; voltar para a lista.
2. Escrever, formatar, citar, reagir, editar e excluir uma mensagem.
3. Anexar foto e PDF: a prévia aparece antes de enviar. Gravar e ouvir um áudio.
4. Marcar prioridade e agendar uma mensagem; conferir a faixa das agendadas.
5. Buscar, abrir um resultado e voltar.
6. Favoritar, abrir Favoritos e ir até a conversa.
7. Criar um grupo e um canal; agendar uma reunião.
8. Fazer uma chamada de voz e uma de vídeo, com compartilhamento de tela no computador.
9. Desligar a rede por um minuto e religar: a faixa aparece e some, nada se perde.
10. No celular: girar a tela com um rascunho e com o teclado aberto; usar o gesto de
    voltar com uma folha aberta.
11. Aumentar o texto do sistema para 200 % e repetir o passo 2.
