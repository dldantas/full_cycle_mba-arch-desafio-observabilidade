# Loja de pedidos: do sintoma ao post-mortem

Desafio de Observabilidade e DevOps/SRE do MBA Arquitetura Full Cycle. Uma api e um worker em TypeScript, com a instrumentação completada (log ↔ trace, travessia da fila, métricas de negócio, dashboard, SLO e alerta), usados para investigar a queixa "fechamos o mês e faltou dinheiro". O resultado da investigação está em [reports/post-mortem.md](reports/post-mortem.md).

## Como rodar

Pré-requisitos: Docker, Docker Compose v2 e `curl`. Nada mais precisa estar instalado. As portas 8080, 8081, 3000, 5432, 6379, 9090, 9093, 9099, 16686, 4317 e 4318 precisam estar livres.

```sh
git clone https://github.com/dldantas/full_cycle_mba-arch-desafio-observabilidade.git
cd full_cycle_mba-arch-desafio-observabilidade
cp .env.example .env
docker compose up -d --build
curl -s localhost:8080/health      # {"status":"ok"}
curl -s localhost:8081/health      # {"status":"ok"}
```

A primeira subida constrói a imagem e roda o seed do Postgres. A api e o worker ficam saudáveis em cerca de 20 s.

| O quê | Onde |
| ----- | ---- |
| api | http://localhost:8080 (`/produtos`, `/produtos/:id`, `POST /pedidos`, `/pedidos/:id`, `/health`, `/metrics`) |
| worker | http://localhost:8081 (`/health`, `/metrics`) |
| Jaeger | http://localhost:16686 |
| Prometheus | http://localhost:9090 (alvos em `/targets`, regras em `/rules`, alertas em `/alerts`) |
| Grafana | http://localhost:3000, usuário e senha vêm de `GRAFANA_ADMIN_USER`/`GRAFANA_ADMIN_PASSWORD` no `.env`. O dashboard **Pedidos** já vem provisionado em `/d/pedidos` |
| Alertmanager | http://localhost:9093 |
| Receptor de alertas | http://localhost:9099 (o que chega aparece em `docker compose logs receptor-alertas`) |

### Roteiro de verificação

```sh
# Métricas de negócio existem em zero antes de qualquer tráfego
curl -s localhost:8080/metrics | grep -E '^(pedidos_|cobrancas_)'
curl -s localhost:8081/metrics | grep -E '^(pedidos_|cobrancas_)'

# Um pedido vira um trace único (api + worker); pegue o trace_id da linha de log
curl -s -XPOST localhost:8080/pedidos -H 'content-type: application/json' \
  -d '{"cliente_id":"cli-0001","itens":[{"produto_id":1,"quantidade":2}]}'
docker compose logs api | tail -3
docker compose logs api worker | grep <trace_id>   # linhas da api e do worker
# e no Jaeger: http://localhost:16686/trace/<trace_id> mostra pedido.criar -> pedido.processar

# Cenário normal: 3 minutos sem nenhum alerta
docker compose restart receptor-alertas
docker compose run --rm -d carga normal
# ... aguarde 3 min ...
docker compose logs receptor-alertas               # só "receptor de alertas ouvindo..."

# Cenário com a queixa: FalhaEmCobrancas chega ao receptor (na reprodução, 2 min 19 s)
docker stop $(docker ps -q --filter name=carga-run)
docker compose run --rm -d carga cenario-a
docker compose logs -f receptor-alertas            # ... alerta=FalhaEmCobrancas status=firing
docker compose logs worker | grep '"level":"error"' | tail -3

# Parar a carga e derrubar tudo (o -v apaga os volumes; ao subir de novo, tudo volta provisionado)
docker stop $(docker ps -q --filter name=carga-run)
docker compose down -v
```

Depois de editar algo em `src/`, rode `docker compose restart api worker`. O código é montado como volume, mas o processo não recarrega sozinho.

## Equivalências com o curso

| Pilar | No curso (Java / Spring) | Aqui (TypeScript / Node) |
| ----- | ------------------------ | ------------------------ |
| Métricas | Micrometer (`MeterRegistry`, `Counter`, `Timer`) exposto pelo Spring Boot Actuator em `/actuator/prometheus`, coletado pelo Prometheus | `prom-client`: `Registry` + `collectDefaultMetrics`, `Histogram` (`http_request_duration_seconds`, middleware Express em [src/api/metricas-http.ts](src/api/metricas-http.ts)) e `Counter` (métricas de negócio em [src/telemetria/metricas.ts](src/telemetria/metricas.ts)), expostos em `/metrics` e coletados por pull |
| Tracing | Micrometer Tracing com o bridge do OpenTelemetry (`micrometer-tracing-bridge-otel`) e exportador OTLP; spans manuais com `Observation`/`@Observed` ou `Tracer` | OpenTelemetry JS: `NodeSDK` (`@opentelemetry/sdk-node`) com `auto-instrumentations-node` (http, express, pg, ioredis) e `OTLPTraceExporter` HTTP direto para o Jaeger; spans manuais `pedido.criar` e `pedido.processar` com `tracer.startActiveSpan`, `span.setAttribute`, `span.recordException` e `span.setStatus({code: ERROR})` (`@opentelemetry/api`, [src/telemetria/rastreio.ts](src/telemetria/rastreio.ts)) |
| Logs estruturados | SLF4J/Logback com encoder JSON (`logstash-logback-encoder`); `traceId`/`spanId` entram pelo MDC, que o Micrometer Tracing preenche | Logger próprio ([src/telemetria/log.ts](src/telemetria/log.ts)) que escreve uma linha JSON no stdout e lê `trace.getActiveSpan().spanContext()` a cada linha, o papel que o MDC faz em Java. `trace_id`/`span_id` estão sempre presentes (vazios sem span ativo); `pedido_id` vem explícito ou de uma chave do `Context` do OTel (`createContextKey`), o equivalente a um valor de MDC com escopo |
| Propagação de contexto | W3C Trace Context (`traceparent`) propagado automaticamente pelas instrumentações de `RestTemplate`/`WebClient` e de mensageria (Spring Kafka/Rabbit com observação ligada, que injetam no header da mensagem) | W3C Trace Context pelo propagador padrão do `NodeSDK`. No HTTP é automático. Na fila Redis é manual: `propagation.inject(context.active(), carrier)` ao publicar ([src/fila/fila.ts](src/fila/fila.ts)), com o carrier viajando no campo `contexto_trace` da mensagem, e `propagation.extract(ROOT_CONTEXT, carrier)` ao consumir ([src/worker/index.ts](src/worker/index.ts)), passado como contexto pai do `pedido.processar` |

## Decisões técnicas

### O erro de cardinalidade

O histograma `http_request_duration_seconds` usava `requisicao.path` como label `route`, ou seja, o caminho concreto (`/produtos/42`, `/pedidos/1234`), em vez do template. **Isso derrubaria um Prometheus em produção porque cada id distinto vira uma série nova (vezes 10 buckets, mais `_sum` e `_count`, vezes métodos e status), e como ids de pedido crescem sem limite, o número de séries ativas cresce com o tráfego até esgotar a memória do Prometheus e tornar as consultas inviáveis.** A correção usa o template da rota que o Express casou (`req.baseUrl + req.route.path`, por exemplo `/produtos/:id`). Requisições que não casam com rota nenhuma, como 404 de URL arbitrária, vão para o valor fixo `rota_desconhecida`, porque usar o caminho ali reabriria o mesmo buraco para quem fizesse varredura de URLs.

A mesma regra vale para as métricas de negócio: nenhuma tem `pedido_id`, `cliente_id` ou valor como label. Esses dados vão no span e no log, onde custam pouco e permitem achar o caso individual.

### Métricas de negócio

As três nascem em zero na subida, inclusive cada valor de `resultado`, porque são incrementadas com `inc(0)` na carga do módulo. Assim o `rate()` e o alerta funcionam desde o primeiro scrape.

| Métrica | Onde incrementa | Pergunta que responde |
| ------- | --------------- | --------------------- |
| `pedidos_criados_total` (counter) | api, depois de gravar e publicar o pedido | Quantos pedidos a loja está aceitando? É a demanda, e o denominador de qualquer conversão |
| `pedidos_confirmados_total` (counter) | worker, quando o pedido é gravado como `confirmado` | Quantos pedidos foram prometidos ao cliente como pagos? É o que o negócio vai entregar |
| `cobrancas_processadas_total{resultado}` (counter; `aprovada`, `recusada`, `falha`) | worker, no resultado de `processarPagamento` | O dinheiro está entrando? `aprovada` é dinheiro, `recusada` é recusa legítima do meio de pagamento, `falha` é o processador sem resposta válida. Comparada com `pedidos_confirmados_total`, revela confirmado sem cobrança: em operação correta, `confirmados == aprovadas` |

Todas existem nos dois processos, porque o registro é compartilhado. Cada processo só incrementa as suas, e as consultas usam `sum()`.

### Dashboard Pedidos (4 painéis)

Arquivo [grafana/provisioning/dashboards/pedidos.json](grafana/provisioning/dashboards/pedidos.json), provisionado na subida. O painel de exemplo de tráfego por rota foi removido: volume sozinho não responde nenhuma das três perguntas.

| Painel | Pergunta que responde |
| ------ | --------------------- |
| **Erro: % de cobranças com falha (limiar do alerta 7,2%) e % de respostas HTTP 5xx** | O sistema está com erro? Mostra o erro que o cliente não vê (falha de cobrança, o complemento do SLI, com a linha do limiar de `FalhaEmCobrancas`) ao lado do erro que o cliente vê (5xx) |
| **Lentidão: latência p95 das requisições HTTP por rota** | O sistema está lento? Mostra o `histogram_quantile(0.95, ...)` por template de rota, sem `/metrics` e `/health` |
| **Dinheiro: pedidos confirmados x cobranças aprovadas por minuto (a diferença é pedido confirmado sem cobrança)** | O dinheiro está entrando? As duas linhas deveriam coincidir, e a terceira (em vermelho) é o vazamento. Foi este painel que levantou a pergunta da investigação |
| **Dinheiro: cobranças por resultado por minuto (aprovada, recusada, falha)** | O dinheiro está entrando? Mostra a composição do fluxo de cobrança e separa recusa legítima de falha do processador |

### Instrumentação de exceções

Todo `catch` do código passa a registrar a exceção no span (`recordException` + status `ERROR`) e a escrever uma linha `level=error` com o motivo. Nenhum fluxo mudou:

- o handler `POST /pedidos` relança o erro, como pede o Express 4;
- o `catch` de `decidirStatusDoPedido` continua engolindo a exceção e devolvendo `confirmado`, porque o defeito é o objeto de estudo e não foi corrigido. Ele agora também conta `resultado="falha"`, marca o span e loga o motivo com `pedido_id`, `cliente_id` e `valor_total`;
- as tentativas de conexão ao banco na subida passaram de `warn` para `error`, com o motivo.

## SLO e alerta

### SLI

**Proporção das cobranças processadas pelo worker que receberam uma resposta válida do processador de pagamento (aprovada ou recusada), sobre todas as cobranças tentadas.** Recusa conta como evento bom: o sistema funcionou e o meio de pagamento disse não. Falha conta como evento ruim: o sistema não sabe se o dinheiro entrou.

```promql
sum(rate(cobrancas_processadas_total{resultado!="falha"}[5m]))
/
sum(rate(cobrancas_processadas_total[5m]))
```

A regra de gravação `sli:cobrancas_sem_falha:razao_rate5m`, em [prometheus/regras/slo-cobrancas.yml](prometheus/regras/slo-cobrancas.yml), calcula essa expressão.

### SLO

**99,5% das cobranças sem falha, numa janela móvel de 30 dias.**

Por que 99,5% e não mais: o processador de pagamento é uma dependência fora do nosso controle, e gateways costumam prometer entre 99,5% e 99,9%. Prometer mais do que a dependência entrega é prometer o que não se cumpre. Por que não menos: cada falha é um pedido em que o negócio não sabe se recebeu (hoje, um pedido entregue de graça), com tíquete médio observado de cerca de R$ 1.000. Abaixo de 99,5% o custo deixa de ser ruído operacional e vira perda que o financeiro enxerga no fechamento.

### Error budget

1 − 0,995 = **0,5% das cobranças em 30 dias**. Em tempo, equivale a 0,005 × 43.200 min = **216 minutos (3 h 36 min) de falha total por mês**. Em volume, no ritmo do tráfego `normal` (cerca de 2 cobranças/s, ~5,2 milhões em 30 dias), equivale a ~26 mil cobranças com falha por mês.

### Do SLO ao limiar da regra

O alerta não pergunta "a taxa de erro está alta?". Ele pergunta "estamos queimando o error budget rápido demais?". A taxa de queima (*burn rate*) é a taxa de erro observada dividida pela taxa que o SLO permite (0,5%). Burn rate 1 gasta o budget em exatamente 30 dias.

Para acordar alguém, usamos o critério do SRE Workbook (Google): paginar quando **2% do budget de 30 dias é consumido em 1 hora**.

```
burn rate = (fração do budget consumida) × (janela do SLO) / (tempo de consumo)
          = 0,02 × 720 h / 1 h
          = 14,4

limiar    = burn rate × error budget
          = 14,4 × (1 − 0,995)
          = 14,4 × 0,005
          = 0,072   →   alerta se mais de 7,2% das cobranças falharem
```

Nesse ritmo o budget do mês inteiro acabaria em 30 dias / 14,4 ≈ 50 horas. É um problema que não pode esperar o expediente seguinte.

A regra, em [prometheus/regras/slo-cobrancas.yml](prometheus/regras/slo-cobrancas.yml), escreve a conta literalmente, para o número não virar constante mágica:

```yaml
- alert: FalhaEmCobrancas
  expr: |
    (
      sum(rate(cobrancas_processadas_total{resultado="falha"}[5m]))
      /
      sum(rate(cobrancas_processadas_total[5m]))
    ) > 14.4 * (1 - 0.995)
  for: 1m
```

- **Janela de `rate()` de 5m.** É a janela curta que o Workbook associa ao burn rate 14,4. O Workbook recomenda combiná-la com uma longa de 1h (`AND`). Não fizemos isso aqui porque, depois de muito tráfego limpo, a janela de 1h levaria cerca de 11 min para diluir (0,40 × t / 60 min = 0,072 → t ≈ 11 min), acima dos 5 min do critério de aceite. A evolução para multi-window está nos itens de ação do post-mortem.
- **`for: 1m`.** Exige que a queima persista por quatro avaliações seguidas (intervalo de 15 s) antes de paginar, e fica dentro do limite de 30 s a 1 min do desafio.
- **Tempo de detecção esperado.** No `cenario-a`, cerca de 40% das cobranças falham. Depois de um período limpo, a razão na janela cresce como 0,40 × t / 300 s e cruza 0,072 em ~54 s. Somando o `for` (60 s), o `group_wait` do Alertmanager (10 s) e a defasagem de coleta e avaliação (até ~30 s), dá entre 2 e 2,5 min. **Medido: 2 min 19 s** do início do `cenario-a` à chegada do webhook no receptor.
- **Silêncio no normal.** No tráfego `normal` a proporção de falha é 0 (as recusas legítimas são evento bom), então a regra não dispara. Sem tráfego, a divisão dá vazio e a regra também não dispara.
