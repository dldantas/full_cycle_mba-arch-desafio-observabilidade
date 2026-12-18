import { context, createContextKey, isSpanContextValid, trace } from '@opentelemetry/api';
import { NOME_DO_SERVICO } from './servico';

type Nivel = 'info' | 'warn' | 'error';

type CamposExtras = Record<string, unknown>;

// Chave de contexto que carrega o pedido em processamento, para que linhas
// escritas em funcoes que nao conhecem o pedido (como a conciliacao) tambem
// saiam com pedido_id.
const CHAVE_DO_PEDIDO = createContextKey('loja.pedido_id');

export function comPedidoNoLog<T>(pedidoId: number, funcao: () => T): T {
  return context.with(context.active().setValue(CHAVE_DO_PEDIDO, pedidoId), funcao);
}

function identificadoresDoTrace(): { trace_id: string; span_id: string } {
  const contextoDoSpan = trace.getActiveSpan()?.spanContext();

  if (!contextoDoSpan || !isSpanContextValid(contextoDoSpan)) {
    return { trace_id: '', span_id: '' };
  }

  return { trace_id: contextoDoSpan.traceId, span_id: contextoDoSpan.spanId };
}

function escrever(level: Nivel, msg: string, extras: CamposExtras = {}): void {
  const pedidoDoContexto = context.active().getValue(CHAVE_DO_PEDIDO);

  const linha = {
    timestamp: new Date().toISOString(),
    level,
    service: NOME_DO_SERVICO,
    msg,
    ...identificadoresDoTrace(),
    ...(pedidoDoContexto !== undefined ? { pedido_id: pedidoDoContexto } : {}),
    ...extras,
  };

  process.stdout.write(JSON.stringify(linha) + '\n');
}

export const log = {
  info(msg: string, extras?: CamposExtras): void {
    escrever('info', msg, extras);
  },
  warn(msg: string, extras?: CamposExtras): void {
    escrever('warn', msg, extras);
  },
  error(msg: string, extras?: CamposExtras): void {
    escrever('error', msg, extras);
  },
};
