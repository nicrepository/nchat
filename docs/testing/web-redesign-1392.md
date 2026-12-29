# #1392 — redesenho: matriz, desempenho e acessibilidade

O que foi conferido antes de ativar o visual novo. A ativação em si está em
[`web-redesign-rollout.md`](../runbooks/web-redesign-rollout.md).

## Os dois visuais na CI

`E2E / Web` roda a suíte inteira nos dois visuais (`NCHAT_E2E_LOOK=current|redesign`).
`apps/web/e2e/helpers/look.ts` concentra o que muda de lugar entre eles. Um teste só é
pulado no visual novo quando verifica algo que ele não tem, como a gaveta no tablet; o
motivo fica escrito no próprio teste.

```bash
NCHAT_E2E_LOOK=redesign pnpm test:e2e:web
```

## Desempenho

Medido na versão compilada, com CPU limitada a 1/4, 300 mensagens de tamanhos variados e
uma rolagem de 7.200 px em 120 quadros. São medianas em uma máquina de desenvolvimento:
servem para comparar as colunas, não como meta absoluta, e por isso não são cobradas em
teste.

| Medida                                     | Antes do redesenho | Atual |  Novo |
| ------------------------------------------ | -----------------: | ----: | ----: |
| Celular: trabalho total da rolagem (ms)    |              1.662 | 1.466 | 1.228 |
| Celular: quadro no percentil 95 (ms)       |               31,9 |  30,3 |  28,2 |
| Celular: conversa na tela (ms)             |              1.080 | 1.112 | 1.038 |
| Computador: trabalho total da rolagem (ms) |              2.444 | 2.044 | 2.298 |
| Computador: quadro no percentil 95 (ms)    |               34,9 |  31,0 |  33,9 |
| Computador: conversa na tela (ms)          |              1.120 | 1.237 | 1.156 |

- "Antes do redesenho" é o commit `2a023aa6`; "Atual" é o visual atual já com as correções
  abaixo.
- No computador o visual novo mostra 55 % mais mensagens na mesma rolagem (110 contra 71),
  por ser mais denso. O custo por mensagem é menor.
- No celular, a primeira pintura do visual atual é a barra "Conversas" (380 ms). O visual
  novo não tem essa barra, então a primeira pintura já é a conversa (cerca de 690 ms).
- CSS total comprimido: de 43 para 65 kB, enquanto os dois visuais existirem.

### O que a medição encontrou

1. **`:has()` em volta da lista de mensagens.** Cada mensagem que entra na tela é uma
   inserção; um `:has()` na página, no `body` ou no `.chat-app` faz o navegador refazer o
   estilo de tudo abaixo dele. No celular eram 834 ms de estilos por rolagem; hoje, 52 ms.
   `scrollCost.test.ts` impede que volte.
2. **Um formatador de hora por mensagem.** Um terço do custo da rolagem, nos dois visuais.
   Agora é um só.

## Acessibilidade

axe (WCAG 2.2 A e AA) em 96 combinações de tela, tamanho (1440, 834 e 360) e tema:

| Verificação                    | Visual novo                                      |
| ------------------------------ | ------------------------------------------------ |
| Contraste                      | nenhuma violação                                 |
| Tamanho de alvo                | nenhuma violação                                 |
| Menus dentro da `listbox`      | já existia no visual atual; tratado na #1413     |
| Nome acessível x texto na tela | iniciais do avatar e data curta dos agendamentos |

O último item não impede o uso: o nome acessível traz a informação completa ("Grupo Projeto
Aurora" em vez de só as iniciais), e a ferramenta pede o texto literal da tela.

Teclado e foco são cobertos pelas specs `redesign-*.spec.ts` e pelas suítes existentes nos
dois visuais. Estados (presença, prioridade, avisos) têm sempre ícone ou texto além da cor.

## O que falta conferir à mão

Leitor de tela e aparelhos reais (iPhone, Android e iPad), pelo roteiro da ativação. Os
testes usam o Chromium com toque simulado.
