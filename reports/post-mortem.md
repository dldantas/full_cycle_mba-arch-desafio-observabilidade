# Post-mortem: pedidos confirmados sem cobrança

| Campo | Valor |
| ----- | ----- |
| Status | Causa raiz identificada, correção definitiva pendente (item de ação 1) |
| Severidade | Alta: perda financeira direta, invisível para o cliente e para o monitoramento HTTP |
| Período reproduzido | 2026-10-15 11:59:42Z a 12:05:02Z (5 min 20 s de `cenario-a`) |
| Formato | Blameless: o documento trata de sistema e processo, não de pessoas |

## Resumo

Quando o processador de pagamento lança uma exceção (em vez de aprovar ou recusar), o worker engole o erro e grava o pedido como `confirmado`. O cliente recebe sucesso, o pedido aparece confirmado, e o dinheiro nunca entra. Na reprodução, 243 pedidos, somando R$ 246.920,94, foram confirmados sem cobrança em 5 minutos e 20 segundos. O alerta `FalhaEmCobrancas`, criado a partir do SLO de cobrança, detectou o problema em 2 min 19 s. Hoje quem detecta é o fechamento do mês.

## Impacto

Período: de 11:59:42Z (início do `cenario-a`) a 12:05:02Z (fim da carga). Todos os horários estão em UTC.

| Pergunta | Número | Origem | Precisão |
| -------- | ------ | ------ | -------- |
| Pedidos afetados | **243** | Contador `cobrancas_processadas_total{resultado="falha"}` no `/metrics` do worker: foi de 0 para 243 no período (o `normal` anterior não gerou nenhuma falha e o processo não reiniciou) | Exato |
| Pedidos afetados | 242,14 | PromQL `sum(increase(cobrancas_processadas_total{resultado="falha"}[320s]))` avaliado em 12:05:02Z | Estimativa: o `increase()` extrapola as bordas da janela a partir de amostras a cada 15 s |
| Pedidos afetados | 243 | Linhas `level=error` com `msg="falha na cobranca: ..."` no log do worker, filtradas pelo período | Exato |
| Pedidos afetados | 243 | Banco: os 243 `pedido_id` dessas linhas de log, consultados em `pedidos`, estão **todos** com `status = 'confirmado'` | Exato |
| Valor envolvido | **R$ 246.920,94** | Soma do campo `valor_total` das 243 linhas de erro do log | Exato |
| Valor envolvido | R$ 246.920,94 | Banco: `SELECT sum(valor_total) FROM pedidos WHERE id IN (<243 ids do log>)` | Exato, bate com o log |
| Afetados antes do alerta disparar | 99 pedidos, R$ 96.597,49 | Linhas de erro do log com `timestamp` anterior a 12:02:01.717Z (chegada do webhook) | Exato |

**A métrica responde quantos, mas não responde quanto.** O contador conta eventos de cobrança. Ele não carrega valor, e não deve carregar: pôr valor ou `pedido_id` como label explodiria a cardinalidade. O valor sai do log (campo `valor_total` nas linhas ligadas ao pedido) e do banco. As três fontes exatas concordam em 243. O `increase()` diverge em menos de 1 pedido, como se espera de uma estimativa.

Para dar proporção: no mesmo período o banco tem 538 pedidos confirmados, que somam R$ 542.578,06. Ou seja, **45% dos pedidos confirmados no período não foram cobrados**. Como o defeito não gera nenhum 5xx, a disponibilidade HTTP ficou em 100% o tempo todo.

## Detecção

**Como foi descoberto hoje.** Pelo financeiro, no fechamento do mês, cruzando pedidos confirmados com o que entrou no caixa. O tempo de detecção é de até um mês. Nenhum sinal técnico existia: as rotas respondiam 2xx, o pedido ficava `confirmado`, nenhuma linha de log era escrita (a exceção ia para um array em memória, o `registro-legado`) e não havia métrica de negócio. O palpite que circulou ("deve ser o banco") não tinha como ser confirmado nem descartado.

**Quanto o alerta leva, medido na reprodução.**

| Evento | Horário (UTC) | Desde o início |
| ------ | ------------- | -------------- |
| `cenario-a` sobe, logo depois de 3 min de `normal` | 11:59:42 | 0 s |
| Primeira linha de erro `falha na cobranca` no log | 11:59:46.498 | 4 s |
| Proporção de falha na janela de 5 min passa de 7,2%: `FalhaEmCobrancas` vai para `pending` | 12:00:46 | 64 s |
| Cumprido o `for: 1m`, a regra vai para `firing` | ~12:01:46 | ~2 min 04 s |
| Webhook chega ao `receptor-alertas` (`alerta=FalhaEmCobrancas status=firing`) | 12:02:01.717 | **2 min 19 s** |

Os 64 s até o `pending` batem com a conta: depois de um período limpo, a proporção de falha na janela de 5 min cresce como 0,40 × t / 300 s. Ela cruza 0,072 em t ≈ 54 s, e a avaliação a cada 15 s arredonda isso para cima. Depois vêm o `for` (60 s) e o `group_wait` do Alertmanager (10 s), mais a defasagem de coleta e avaliação.

**O que a diferença significa.** É a diferença entre até ~30 dias e ~2 minutos, umas quatro ordens de grandeza. No ritmo da reprodução (cerca de 45 pedidos e R$ 46 mil por minuto sem cobrança), o alerta limita a exposição a cerca de 99 pedidos, contra um mês inteiro do mesmo ritmo. Também muda **quem** descobre: hoje é o financeiro, depois do fato e sem contexto técnico; com o alerta, é o plantão, durante o fato e com `trace_id`, log e métrica apontando o mesmo pedido. O alerta, porém, só detecta. Enquanto o defeito existir, cada minuto até alguém agir continua custando dinheiro (veja os itens de ação 1 e 2).

## Causa raiz

Arquivo `src/worker/conciliacao.ts`, função `decidirStatusDoPedido`. Trecho original, como está no repositório base:

```ts
export async function decidirStatusDoPedido(
  clienteId: string,
  valorTotal: number
): Promise<StatusDoPedido> {
  let recusado = false;

  try {
    const resultado = await processarPagamento(clienteId, valorTotal);
    recusado = !resultado.aprovado;
  } catch (erro) {
    registrarFalhaLegado(erro);
  }

  return recusado ? 'recusado' : 'confirmado';
}
```

O status padrão é "não recusado" (`let recusado = false`). Quando `processarPagamento` lança exceção (`gateway respondeu de forma inesperada`), o `catch` só guarda o erro num array em memória (`registrarFalhaLegado`, limitado a 500 itens e perdido a cada reinício) e segue em frente. `recusado` continua `false`, e a função devolve `confirmado`. Uma cobrança que **não aconteceu** é tratada como aprovada. O sistema falha aberto (*fail-open*) num ponto em que deveria falhar fechado.

Na reprodução, todas as 243 falhas vieram de clientes cujo identificador termina em 7. Esse é o grupo que o `cenario-a` injeta, e é onde o processador simulado lança a exceção. O gatilho é o processador falhar. O defeito é o worker tratar falha como sucesso.

## Evidências

**1. Trace no Jaeger: `ae7d2b3de4b00f27d250d531d9f6c5de`** (pedido 693, cliente `cli-0247`, R$ 1.042,05)

Abrir em `http://localhost:16686/trace/ae7d2b3de4b00f27d250d531d9f6c5de`. É um trace único que atravessa a fila:

```
api     POST /pedidos
api       └ pedido.criar          pedido.id=693  pedido.valor_total=1042.05  cliente.id=cli-0247
api           ├ pg.query:INSERT ... / lpush
worker        └ pedido.processar  (CONSUMER, filho de pedido.criar)
                  otel.status_code=ERROR
                  otel.status_description="gateway respondeu de forma inesperada"
                  cobranca.resultado=falha
                  pedido.status=confirmado          <- a contradição
                  evento exception:
                    Error: gateway respondeu de forma inesperada
                      at processarPagamento (/app/src/worker/pagamento.ts:31:11)
                      at async decidirStatusDoPedido (/app/src/worker/conciliacao.ts:17:23)
```

O mesmo span tem a cobrança em erro **e** o pedido confirmado, e o stacktrace aponta para a função da causa raiz.

**2. PromQL**

```promql
sum(increase(pedidos_confirmados_total[320s]))
  - sum(increase(cobrancas_processadas_total{resultado="aprovada"}[320s]))
```

Resultado em 12:05:02Z: **242,14**. São pedidos confirmados que não têm cobrança aprovada correspondente. No `normal` essa diferença é 0 (às 11:59:29Z, `pedidos_confirmados_total = 369` e `cobrancas_processadas_total{resultado="aprovada"} = 369`). A query complementar `sum(increase(cobrancas_processadas_total{resultado="falha"}[320s]))` dá o mesmo 242,14, o que mostra que cada falha virou um confirmado. A proporção usada pelo alerta, `sum(rate(cobrancas_processadas_total{resultado="falha"}[5m])) / sum(rate(cobrancas_processadas_total[5m]))`, estava em **0,413** no mesmo instante, contra o limiar de 0,072.

**3. Busca no log**

```sh
docker compose logs api worker | grep ae7d2b3de4b00f27d250d531d9f6c5de
```

Resultado: quatro linhas, dos dois processos, ligadas pelo `trace_id`:

```
api-1     | {"timestamp":"2026-10-15T12:02:08.810Z","level":"info","service":"api","msg":"pedido 693 criado para cli-0247","trace_id":"ae7d2b3de4b00f27d250d531d9f6c5de","span_id":"af9e84084230c4fb","pedido_id":693,"cliente_id":"cli-0247","valor_total":1042.05}
worker-1  | {"timestamp":"2026-10-15T12:02:08.810Z","level":"info","service":"worker","msg":"mensagem do pedido 693 recebida da fila","trace_id":"ae7d2b3de4b00f27d250d531d9f6c5de","span_id":"d736913b3bab0c52","pedido_id":693}
worker-1  | {"timestamp":"2026-10-15T12:02:08.857Z","level":"error","service":"worker","msg":"falha na cobranca: gateway respondeu de forma inesperada","trace_id":"ae7d2b3de4b00f27d250d531d9f6c5de","span_id":"d736913b3bab0c52","pedido_id":693,"cliente_id":"cli-0247","valor_total":1042.05}
worker-1  | {"timestamp":"2026-10-15T12:02:08.859Z","level":"info","service":"worker","msg":"pedido 693 ficou confirmado","trace_id":"ae7d2b3de4b00f27d250d531d9f6c5de","span_id":"d736913b3bab0c52","pedido_id":693,"status":"confirmado","valor_total":1042.05}
```

Dois milissegundos depois do `error` da cobrança, o mesmo pedido fica `confirmado`. Para contar o período inteiro:

```sh
docker compose logs worker --no-log-prefix | grep '"level":"error"' | grep -c 'falha na cobranca'
```

Resultado: **243** linhas, todas com o mesmo motivo (`gateway respondeu de forma inesperada`). A soma de `valor_total` dessas linhas dá R$ 246.920,94.

## Lições aprendidas

**O que correu bem**

- Com métricas de negócio, a pergunta apareceu sozinha: o painel "pedidos confirmados x cobranças aprovadas" descolou assim que o `cenario-a` subiu, sem ninguém precisar saber onde procurar.
- A correlação log ↔ trace ↔ métrica levou do sintoma ao pedido individual e à linha de código sem palpite: a métrica disse quantos, o log disse quais e quanto, e o trace mostrou onde, com o stacktrace.
- O alerta derivado do SLO ficou em silêncio durante 3 minutos de tráfego normal (incluindo recusas legítimas) e disparou em 2 min 19 s no cenário de falha.
- Três fontes independentes (contador, log e banco) concordaram exatamente em 243 pedidos e R$ 246.920,94.

**O que correu mal**

- O defeito produzia sucesso. Todo o monitoramento existente era de caixa preta (HTTP 2xx, latência) e não tinha como ver isso. Disponibilidade 100% conviveu com 45% dos pedidos sem cobrança.
- A exceção era capturada e guardada num registro em memória que ninguém lia, que se perdia a cada reinício e que guardava no máximo 500 itens. O sistema sabia do erro e não contava a ninguém.
- O código decide o status por omissão (`recusado = false` como padrão), então qualquer caminho imprevisto vira `confirmado`.
- A detecção dependeu do fechamento financeiro mensal, e o palpite ("problema do banco") circulou porque não havia dado para refutá-lo.

**Onde tivemos sorte**

- O processador simulado falha de forma determinística (sempre para os mesmos clientes), então o problema era reproduzível sob demanda. Uma falha intermitente de gateway real seria bem mais difícil de isolar.
- A informação para reconstruir o prejuízo ainda estava no banco: os pedidos têm `cliente_id` e `valor_total`, e é possível cruzá-los com o que o gateway efetivamente cobrou.
- O valor de cada pedido viajava na mensagem da fila, o que permitiu colocá-lo no log e no span sem nenhuma consulta extra.

## Itens de ação

| # | Ação | Tipo | Prioridade |
| - | ---- | ---- | ---------- |
| 1 | **Correção definitiva** (descrita, não executada neste trabalho): em `decidirStatusDoPedido` (`src/worker/conciliacao.ts`), falha do processador não pode virar `confirmado`. Introduzir um terceiro desfecho (por exemplo, `pagamento_pendente`) ou relançar a exceção para o pedido voltar à fila com retentativa limitada e, esgotadas as tentativas, ir para uma fila de mensagens mortas. O pedido só fica `confirmado` com `resultado.aprovado === true` | Evitar | P0 |
| 2 | Levantar todos os pedidos `confirmado` sem autorização de pagamento desde a introdução do defeito, conciliar com o extrato do gateway e recobrar ou contatar os clientes | Mitigar | P0 |
| 3 | Persistir a autorização do pagamento no pedido (`autorizacao`) e criar uma métrica/alerta de conciliação: `pedidos_confirmados_total - cobrancas_processadas_total{resultado="aprovada"}` diferente de zero por mais de alguns minutos dispara aviso, independentemente da causa | Mitigar | P1 |
| 4 | Remover o `registro-legado` em memória e proibir `catch` que não registra no span e no log (regra de lint ou revisão de código) | Evitar | P1 |
| 5 | Evoluir `FalhaEmCobrancas` para alerta *multi-window, multi-burn-rate* (janelas de 1h e 5m com burn rate 14,4, mais 6h e 30m com burn rate 6) e acompanhar o consumo do error budget no dashboard | Mitigar | P2 |
| 6 | Teste automatizado do worker com o processador lançando exceção, garantindo que o pedido nunca termine `confirmado` | Evitar | P1 |

## Timeline

Todos os horários são de 2026-10-15, em UTC, e foram tirados dos logs dos containers, da API do Prometheus, do Jaeger e do log do `receptor-alertas`.

| Horário | Evento | Fonte |
| ------- | ------ | ----- |
| (mês anterior) | Financeiro fecha o mês, encontra pedidos confirmados sem entrada de dinheiro e abre a queixa. Grafana não mostra nada, e a hipótese "problema do banco" circula sem evidência | Relato do incidente |
| 11:55:46 | `api` e `worker` sobem com a instrumentação completa: logs com `trace_id`/`span_id` vazios na subida e contadores de negócio expostos em zero | `docker compose logs`, `/metrics` |
| 11:56:00 | Pedido de teste 25: um trace único `df8433bf...` com `pedido.criar` (api) e `pedido.processar` (worker) confirma a travessia da fila | Jaeger, log |
| 11:56:16 | `receptor-alertas` reiniciado e `carga normal` iniciada | Terminal |
| 11:59:29 | 3 min de `normal` sem nenhum alerta. `falha = 0`, `recusada = 31`, `pedidos_confirmados_total = aprovada = 369` | `receptor-alertas`, `/metrics` |
| 11:59:42 | `normal` parado, `cenario-a` iniciado (**início do impacto na reprodução**) | Terminal |
| 11:59:46.498 | Primeira linha `level=error` `falha na cobranca: gateway respondeu de forma inesperada` | Log do worker |
| 12:00:46 | `FalhaEmCobrancas` em `pending`: proporção de falha na janela de 5 min acima de 7,2% | API `/api/v1/alerts` do Prometheus |
| ~12:01:46 | `FalhaEmCobrancas` em `firing`, depois do `for: 1m` | Prometheus |
| 12:02:01.717 | `alerta=FalhaEmCobrancas status=firing` no receptor (**detecção: 2 min 19 s**). Até aqui, 99 pedidos (R$ 96.597,49) afetados | Log do `receptor-alertas`, log do worker |
| 12:02:08 | Trace `ae7d2b3d...` (pedido 693): `pedido.processar` em `ERROR` com `pedido.status=confirmado`, e o stacktrace aponta para `decidirStatusDoPedido` | Jaeger |
| 12:05:00.049 | Última falha de cobrança do período | Log do worker |
| 12:05:02 | `cenario-a` parado (**fim do impacto na reprodução**). `falha = 243`, `confirmados - aprovadas = 243` | Terminal, `/metrics` |
| 12:05:22 em diante | Impacto quantificado: `increase()` = 242,14; log = 243 linhas e R$ 246.920,94; banco = 243 pedidos `confirmado` e R$ 246.920,94 | Prometheus, log, Postgres |
| Depois | Leitura de `conciliacao.ts` guiada pelo stacktrace do span. A causa raiz foi confirmada **depois** da evidência de telemetria, não antes | Código |
