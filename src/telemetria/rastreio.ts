import { SpanStatusCode, trace, type Span } from '@opentelemetry/api';
import { NOME_DO_SERVICO } from './servico';

export const tracer = trace.getTracer(NOME_DO_SERVICO);

function comoErro(erro: unknown): Error {
  return erro instanceof Error ? erro : new Error(String(erro));
}

export function motivoDoErro(erro: unknown): string {
  return comoErro(erro).message;
}

// Registra a excecao no span informado (ou no span ativo) e marca o status como erro.
export function registrarExcecao(erro: unknown, span: Span | undefined = trace.getActiveSpan()): void {
  if (!span) {
    return;
  }

  span.recordException(comoErro(erro));
  span.setStatus({ code: SpanStatusCode.ERROR, message: motivoDoErro(erro) });
}
