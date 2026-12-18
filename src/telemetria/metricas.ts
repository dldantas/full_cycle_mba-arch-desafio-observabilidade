import client from 'prom-client';

export const registro = new client.Registry();

client.collectDefaultMetrics({ register: registro });

export const TIPO_DE_CONTEUDO = registro.contentType;

export function coletar(): Promise<string> {
  return registro.metrics();
}

// Metricas de negocio. Nenhuma usa identificador de pedido ou de cliente como
// label: esses identificadores vao no span e no log, onde custam barato.

export const pedidosCriados = new client.Counter({
  name: 'pedidos_criados_total',
  help: 'Pedidos aceitos pela api e publicados na fila',
  registers: [registro],
});

export const pedidosConfirmados = new client.Counter({
  name: 'pedidos_confirmados_total',
  help: 'Pedidos que o worker gravou com status confirmado',
  registers: [registro],
});

export const RESULTADOS_DE_COBRANCA = ['aprovada', 'recusada', 'falha'] as const;
export type ResultadoDeCobranca = (typeof RESULTADOS_DE_COBRANCA)[number];

export const cobrancasProcessadas = new client.Counter({
  name: 'cobrancas_processadas_total',
  help: 'Cobrancas tentadas pelo worker, por resultado do processador de pagamento',
  labelNames: ['resultado'],
  registers: [registro],
});

// Toda serie nasce em zero na subida, antes do primeiro evento.
pedidosCriados.inc(0);
pedidosConfirmados.inc(0);
for (const resultado of RESULTADOS_DE_COBRANCA) {
  cobrancasProcessadas.inc({ resultado }, 0);
}
