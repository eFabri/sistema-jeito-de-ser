// src/lib/credito.ts — uso e estorno do crédito de troca (clientes.credito_troca) numa venda.
// O histórico fica em creditos_clientes, cujo CHECK só aceita tipo 'entrada' ou 'uso'.
// Roda depois de a venda estar gravada: falha vira aviso. Histórico primeiro, saldo depois;
// se o saldo não gravar, o histórico é removido para os dois não divergirem.
import { avisar, reais } from '@/lib/gravacao'

type Venda = { id: number | string; codigo_legado?: number | string | null }

// Leva sempre o id para o estorno achar exatamente esta venda (#12 não pode casar com #123)
const numero = (v: Venda) => v.codigo_legado ? `#${v.codigo_legado} (id ${v.id})` : `#${v.id}`
const descricaoUso = (v: Venda) => `Crédito de troca utilizado na venda ${numero(v)}`

async function lancar(
  supabase: any, cod_cliente: number | string, tipo: 'entrada' | 'uso', valor: number, descricao: string, novoSaldo: number,
): Promise<string | null> {
  const { data: hist, error: errHist } = await supabase.from('creditos_clientes')
    .insert({ cod_cliente, tipo, valor, descricao }).select('id').single()
  if (errHist || !hist) return errHist?.message || 'histórico não gravado'

  const { data: cli, error: errCli } = await supabase.from('clientes')
    .update({ credito_troca: novoSaldo }).eq('id', cod_cliente).select('id')
  if (!errCli && cli?.length) return null

  const { error: errDesf } = await supabase.from('creditos_clientes').delete().eq('id', hist.id)
  return `${errCli?.message || 'cliente não encontrado'}${errDesf ? `; histórico #${hist.id} ficou sem baixa: ${errDesf.message}` : ''}`
}

export async function usarCreditoTroca(supabase: any, venda: Venda, cod_cliente: number | string, valor: number, avisos: string[]) {
  const rotulo = `Venda #${venda.id}`
  const { data: cli, error } = await supabase.from('clientes').select('credito_troca').eq('id', cod_cliente).maybeSingle()
  if (error || !cli) {
    avisar(avisos, rotulo, `O crédito de ${reais(valor)} usado nesta venda não foi baixado do saldo da cliente.`, error?.message)
    return
  }
  const saldo = Number(cli.credito_troca || 0)
  const debito = Math.min(valor, saldo)
  if (debito < valor) {
    avisar(avisos, rotulo, `A venda usou ${reais(valor)} de crédito, mas a cliente só tinha ${reais(saldo)}. Confira o saldo dela.`)
  }
  if (debito <= 0) return
  const falha = await lancar(supabase, cod_cliente, 'uso', debito, descricaoUso(venda), Math.round((saldo - debito) * 100) / 100)
  if (falha) avisar(avisos, rotulo, `O crédito de ${reais(debito)} usado nesta venda não foi baixado do saldo da cliente.`, falha)
}

export async function estornarCreditoTroca(supabase: any, venda: Venda, cod_cliente: number | string, avisos: string[]) {
  const rotulo = `Venda #${venda.id}`
  const { data: uso, error } = await supabase.from('creditos_clientes')
    .select('valor').eq('cod_cliente', cod_cliente).eq('tipo', 'uso').eq('descricao', descricaoUso(venda)).limit(1).maybeSingle()
  if (error) {
    avisar(avisos, rotulo, 'Não foi possível conferir se esta venda usou crédito de troca. Confira o saldo da cliente.', error.message)
    return
  }
  if (!uso) return
  const valor = Number(uso.valor)
  const { data: cli, error: errCli } = await supabase.from('clientes').select('credito_troca').eq('id', cod_cliente).maybeSingle()
  const falha = errCli || !cli
    ? errCli?.message || 'cliente não encontrado'
    : await lancar(supabase, cod_cliente, 'entrada', valor, `Estorno de crédito de troca — venda ${numero(venda)} cancelada`,
        Math.round((Number(cli.credito_troca || 0) + valor) * 100) / 100)
  if (falha) avisar(avisos, rotulo, `O crédito de ${reais(valor)} usado nesta venda não voltou para o saldo da cliente. Acerte manualmente.`, falha)
}
