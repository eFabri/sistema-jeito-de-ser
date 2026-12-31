// src/app/api/financeiro/receber/route.ts
import { NextRequest, NextResponse } from 'next/server'
import { createServerSupabase } from '@/lib/supabase/server'
import { Reversao } from '@/lib/gravacao'

export async function POST(req: NextRequest) {
  const supabase = await createServerSupabase()
  const { cod_conta, valor_recebido, forma_pgto, juros = 0, desconto = 0, data_pgto, tipo = 'total' } = await req.json()

  const { data: conta, error: errConta } = await supabase
    .from('contas_a_receber')
    .select('*, clientes!cod_cliente(id, nome)')
    .eq('id', cod_conta)
    .single()

  if (errConta || !conta) return NextResponse.json({ erro: 'Conta não encontrada' }, { status: 404 })

  if (conta.pago) return NextResponse.json({ erro: 'Esta parcela já está quitada. Recarregue a página.' }, { status: 409 })

  const hoje = data_pgto || new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' })
  const saldoAtual = conta.parcialmente_pago
    ? Number(conta.saldo_devedor_original || conta.saldo_devedor || conta.valor)
    : Number(conta.valor || 0)

  // Para pagamento total: saldo zera independente do valor enviado
  // Para parcial: saldo reduz pelo valor recebido (desconto já incluso no valor_recebido)
  const novoSaldo = tipo === 'total' ? 0 : Math.max(0, saldoAtual - valor_recebido)
  const quitado   = tipo === 'total' || novoSaldo < 0.01

  // Os juros são somados SÓ aqui: as telas mandam valor_recebido sem juros (e já com o desconto subtraído).
  // O que entra no caixa = valor_recebido + juros
  const cashRecebido = Math.round((valor_recebido + juros) * 100) / 100

  // recebimento → baixa → caixa: se um falhar, os anteriores são desfeitos
  const reversao = new Reversao(`Parcela #${cod_conta}`)

  // Registra recebimento
  const { data: receb, error: errReceb } = await supabase.from('recebimentos').insert({
    cod_conta,
    cod_cliente:    conta.cod_cliente,
    cod_venda:      conta.cod_venda,
    data_pgto:      hoje,
    forma_pgto,
    valor_recebido: cashRecebido,
    desconto,
    entrada: 'Caixa',
  }).select('id').single()
  if (errReceb || !receb) return reversao.falhar('Erro ao registrar o recebimento: ' + (errReceb?.message ?? 'sem resposta do banco'))
  reversao.adicionar(`recebimento #${receb.id}`, () => supabase.from('recebimentos').delete().eq('id', receb.id))

  // Atualiza conta a receber
  const novoValorPago = (Number(conta.valor_pago) || 0) + valor_recebido
  const { data: baixada, error: errUpdate } = await supabase.from('contas_a_receber').update({
    pago:                   quitado,
    status:                 quitado ? 'Pago' : 'Pago Parcial',
    juros:                  (Number(conta.juros) || 0) + juros,
    inadimplente:           false,
    saldo_devedor:          novoSaldo,
    saldo_devedor_original: quitado ? 0 : novoSaldo,
    valor_pago:             novoValorPago,
    parcialmente_pago:      !quitado,
    data_recebimento:       hoje,
  }).eq('id', cod_conta).not('pago', 'is', true).select('id')
  if (errUpdate) return reversao.falhar('Erro ao dar baixa na parcela: ' + errUpdate.message)
  if (!baixada?.length) return reversao.falhar('Esta parcela já foi quitada em outra tela. Recarregue a página', 409)
  reversao.adicionar('baixa da parcela', () => supabase.from('contas_a_receber').update({
    pago:                   conta.pago,
    status:                 conta.status,
    juros:                  conta.juros,
    inadimplente:           conta.inadimplente,
    saldo_devedor:          conta.saldo_devedor,
    saldo_devedor_original: conta.saldo_devedor_original,
    valor_pago:             conta.valor_pago,
    parcialmente_pago:      conta.parcialmente_pago,
    data_recebimento:       conta.data_recebimento,
  }).eq('id', cod_conta))

  // Fluxo de caixa
  const { error: errFluxo } = await supabase.from('fluxo_caixa').insert({
    tipo_caixa:  'Caixa',
    descricao:   `Recebimento ${quitado ? '' : 'parcial '}parcela ${conta.parcela || ''}`.trim(),
    historico:   `Cliente: ${(conta as any).clientes?.nome || ''} | Venda #${conta.cod_venda}${desconto > 0 ? ` | Desconto: R$ ${Number(desconto).toFixed(2)}` : ''}`,
    credito:     cashRecebido,
    debito:      0,
    data:        hoje,
    tipo:        'C',
    condicao:    forma_pgto,
  })
  if (errFluxo) return reversao.falhar('Erro ao lançar no caixa: ' + errFluxo.message)

  return NextResponse.json({ ok: true, quitado, saldo_restante: novoSaldo })
}
