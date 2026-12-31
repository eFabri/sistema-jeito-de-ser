// src/app/api/trocas/[id]/route.ts
import { NextRequest, NextResponse } from 'next/server'
import { createServerSupabase } from '@/lib/supabase/server'
import { ajustarEstoque, avisar, reais } from '@/lib/gravacao'

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const supabase = await createServerSupabase()
  const { id } = await params

  const { data, error } = await supabase
    .from('vendas_trocas')
    .select('*, vendas_trocas_itens(*), clientes(nome, celular)')
    .eq('id', id)
    .single()
  if (error) return NextResponse.json({ erro: error.message }, { status: 404 })
  return NextResponse.json(data)
}

// DELETE: exclui a troca e depois reverte o estoque (subtrai devolvidos, soma novos de volta).
// A diferença paga continua no caixa: dinheiro nunca é apagado automaticamente, só avisado.
export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const supabase = await createServerSupabase()
  const { id } = await params

  const { data: troca, error: errT } = await supabase
    .from('vendas_trocas')
    .select('id, diferenca, vendas_trocas_itens(cod_produto, produto, quantidade, valor)')
    .eq('id', id).maybeSingle()
  if (errT) return NextResponse.json({ erro: 'Erro ao carregar a troca (nada foi alterado): ' + errT.message }, { status: 500 })
  if (!troca) return NextResponse.json({ erro: 'Troca não encontrada' }, { status: 404 })

  // Exclui primeiro: se falhar, o estoque não foi tocado (itens caem por ON DELETE CASCADE)
  const { data: excluida, error } = await supabase.from('vendas_trocas').delete().eq('id', id).select('id')
  if (error) return NextResponse.json({ erro: 'Erro ao excluir a troca (nada foi alterado): ' + error.message }, { status: 500 })
  if (!excluida?.length) return NextResponse.json({ erro: 'Esta troca já foi excluída' }, { status: 409 })

  const avisos: string[] = []
  const rotulo = `Troca #${id}`

  if (Number(troca.diferenca) > 0) {
    const { data: noCaixa, error: errF } = await supabase
      .from('fluxo_caixa').select('credito, condicao').eq('descricao', `Diferença troca #${id}`)
    if (errF) {
      avisar(avisos, rotulo, `Não foi possível conferir se a diferença de ${reais(Number(troca.diferenca))} está no caixa. Confira no Financeiro.`, errF.message)
    }
    for (const f of noCaixa || []) {
      avisar(avisos, rotulo, `A diferença de ${reais(Number(f.credito))} (${f.condicao}) paga nesta troca continua registrada no caixa. Se o dinheiro foi devolvido à cliente, acerte no caixa.`)
    }
  }

  // Devolvido (valor < 0) sai do estoque; novo (valor > 0) volta
  await ajustarEstoque(supabase, (troca.vendas_trocas_itens || []).map((i: any) => ({
    cod_produto: i.cod_produto, produto: i.produto,
    delta: Number(i.valor) < 0 ? -Number(i.quantidade) : Number(i.quantidade),
  })), avisos, rotulo)

  return NextResponse.json({ ok: true, avisos })
}
