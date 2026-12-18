import { trace } from '@opentelemetry/api';
import { log } from '../telemetria/log';
import { cobrancasProcessadas } from '../telemetria/metricas';
import { motivoDoErro, registrarExcecao } from '../telemetria/rastreio';
import { processarPagamento } from './pagamento';
import { registrarFalhaLegado } from './registro-legado';

export type StatusDoPedido = 'confirmado' | 'recusado';

export async function decidirStatusDoPedido(
  clienteId: string,
  valorTotal: number
): Promise<StatusDoPedido> {
  let recusado = false;

  try {
    const resultado = await processarPagamento(clienteId, valorTotal);
    recusado = !resultado.aprovado;
    cobrancasProcessadas.inc({ resultado: resultado.aprovado ? 'aprovada' : 'recusada' });
    trace.getActiveSpan()?.setAttribute('cobranca.resultado', resultado.aprovado ? 'aprovada' : 'recusada');
  } catch (erro) {
    cobrancasProcessadas.inc({ resultado: 'falha' });
    trace.getActiveSpan()?.setAttribute('cobranca.resultado', 'falha');
    registrarExcecao(erro);
    log.error('falha na cobranca: ' + motivoDoErro(erro), {
      cliente_id: clienteId,
      valor_total: valorTotal,
    });
    registrarFalhaLegado(erro);
  }

  return recusado ? 'recusado' : 'confirmado';
}
