// src/app/api/vendas/[id]/route.ts
import { NextRequest, NextResponse } from 'next/server'
import { createServerSupabase } from '@/lib/supabase/server'
import { Reversao, ajustarEstoque, avisar, reais } from '@/lib/gravacao'

export async function GET(_req: NextRequest, { params }: { params: { id: string } }) {
  const supabase = await createServerSupabase()

  const { data: venda, error } = await supabase
    .from('vendas')
    .select('*')
    .eq('id', params.id)
    .single()

  if (error || !venda) return NextResponse.json({ erro: 'Venda não encontrada' }, { status: 404 })

  const { data: itens }      = await supabase.from('vendas_itens').select('*').eq('cod_venda', params.id)
  const { data: pagamentos } = await supabase.from('vendas_pagamento').select('*').eq('cod_venda', params.id)
  const { data: crediario }  = await supabase.from('contas_a_receber').select('*').eq('cod_venda', params.id).order('data_vencimento', { ascending: true })
  const { data: cliente }    = venda.cod_cliente
    ? await supabase.from('clientes').select('id, nome, celular, whatsapp, cpf, endereco, cidade').eq('id', venda.cod_cliente).single()
    : { data: null }

  return NextResponse.json({ venda, itens: itens || [], pagamentos: pagamentos || [], crediario: crediario || [], cliente })
}

export async function PATCH(req: NextRequest, { params }: { params: { id: string } }) {
  const supabase = await createServerSupabase()
  const body = await req.json()
  const { data, error } = await supabase
    .from('vendas').update(body).eq('id', params.id).select().single()
  if (error) return NextResponse.json({ erro: error.message }, { status: 500 })
  return NextResponse.json(data)
}

// PUT /api/vendas/[id] — edição completa com reconciliação de estoque
export async function PUT(req: NextRequest, { params }: { params: { id: string } }) {
  const supabase = await createServerSupabase()
  const { id } = params
  const body = await req.json()
  const { itens = [], pagamentos = [], parcelas = [], valor_total, observacao, data } = body

  // 1. Carregar tudo antes de gravar qualquer coisa
  const [rVenda, rItens, rPgtos, rParcelas] = await Promise.all([
    supabase.from('vendas').select('id, data, cod_cliente').eq('id', id).maybeSingle(),
    supabase.from('vendas_itens').select('*').eq('cod_venda', id),
    supabase.from('vendas_pagamento').select('*').eq('cod_venda', id),
    supabase.from('contas_a_receber').select('*').eq('cod_venda', id).eq('pago', false),
  ])
  const errCarga = rVenda.error || rItens.error || rPgtos.error || rParcelas.error
  if (errCarga) return NextResponse.json({ erro: 'Erro ao carregar a venda (nada foi alterado): ' + errCarga.message }, { status: 500 })
  if (!rVenda.data) return NextResponse.json({ erro: 'Venda não encontrada' }, { status: 404 })
  const vendaAtual  = rVenda.data
  const oldItens    = rItens.data || []
  const oldPgtos    = rPgtos.data || []
  const oldParcelas = rParcelas.data || []
  const oldItemMap    = new Map(oldItens.map((i: any) => [Number(i.id), i]))
  const oldParcelaMap = new Map(oldParcelas.map((p: any) => [Number(p.id), p]))

  const itensComId    = (itens as any[]).filter(i => i.id)
  const parcelasComId = (parcelas as any[]).filter(p => p.id)
  if (itensComId.some(i => !oldItemMap.has(Number(i.id))) || parcelasComId.some(p => !oldParcelaMap.has(Number(p.id)))) {
    return NextResponse.json({ erro: 'Esta venda mudou depois que a tela foi aberta (item removido ou parcela já paga). Recarregue a página e refaça a edição.' }, { status: 409 })
  }

  // Do passo 2 ao 5 qualquer falha devolve a venda ao estado anterior
  const reversao = new Reversao(`Venda #${id}`)

  // 2. Itens: insere novos, atualiza existentes e só então apaga os removidos
  const camposItem = (item: any) => ({
    produto: item.produto,
    cod_produto: item.cod_produto || null,
    quantidade: item.quantidade,
    preco_venda: item.preco_venda,
    desconto_valor: item.desconto_valor || 0,
    desconto_pct: 0,
    sub_total: Number(item.quantidade) * Number(item.preco_venda) - Number(item.desconto_valor || 0),
  })
  const itensNovos = (itens as any[]).filter(i => !i.id)
  if (itensNovos.length > 0) {
    const { data: ins, error } = await supabase.from('vendas_itens')
      .insert(itensNovos.map(i => ({ cod_venda: id, ...camposItem(i) }))).select('id')
    if (error) return reversao.falhar('Erro ao gravar os itens novos: ' + error.message)
    const ids = (ins || []).map((r: any) => r.id)
    reversao.adicionar('itens novos', () => supabase.from('vendas_itens').delete().in('id', ids))
  }
  for (const item of itensComId) {
    const { id: _id, cod_venda: _cv, codigo_legado: _cl, ...anterior } = oldItemMap.get(Number(item.id)) as any
    const { error } = await supabase.from('vendas_itens').update(camposItem(item)).eq('id', item.id)
    if (error) return reversao.falhar(`Erro ao atualizar o item "${item.produto}": ` + error.message)
    reversao.adicionar(`item "${item.produto}"`, () => supabase.from('vendas_itens').update(anterior).eq('id', item.id))
  }
  const itensMantidos  = new Set(itensComId.map(i => Number(i.id)))
  const itensRemovidos = oldItens.filter((i: any) => !itensMantidos.has(Number(i.id)))
  if (itensRemovidos.length > 0) {
    const { error } = await supabase.from('vendas_itens').delete().in('id', itensRemovidos.map((i: any) => i.id))
    if (error) return reversao.falhar('Erro ao remover itens: ' + error.message)
    reversao.adicionar('itens removidos', () => supabase.from('vendas_itens').insert(itensRemovidos))
  }

  // 3. Pagamentos: insere os novos ANTES de remover os antigos (nunca deixa a venda sem pagamento).
  //    vendas_pagamento.data é NOT NULL: preserva a data do pagamento antigo de mesma forma
  //    (ex.: entrada de crediário com data futura); se não houver, usa a data da venda.
  const dataVendaPgto = data || vendaAtual.data

  const usados = new Set<number>()
  const acharAntigo = (p: any) => {
    const livres = oldPgtos.filter((o: any) => !usados.has(o.id) && o.forma === p.forma)
    const m = livres.find((o: any) => Number(o.valor) === Number(p.valor)) || livres[0]
    if (m) usados.add(m.id)
    return m
  }
  const novosPgtos = (pagamentos as any[]).map(p => {
    const old = acharAntigo(p)
    return {
      cod_venda: Number(id),
      forma: p.forma,
      valor: p.valor,
      operadora: p.operadora || old?.operadora || null,
      conta: old?.conta ?? null,
      parcela: old?.parcela ?? null,
      conta_a_receber: p.forma === 'Crediário',
      parcelas: old?.parcelas ?? null,
      data: old?.data || dataVendaPgto,
    }
  })
  if (novosPgtos.length > 0) {
    const { data: ins, error } = await supabase.from('vendas_pagamento').insert(novosPgtos).select('id')
    if (error) return reversao.falhar('Erro ao salvar os pagamentos: ' + error.message)
    const ids = (ins || []).map((r: any) => r.id)
    reversao.adicionar('pagamentos novos', () => supabase.from('vendas_pagamento').delete().in('id', ids))
  }
  if (oldPgtos.length > 0) {
    const { error } = await supabase.from('vendas_pagamento').delete().in('id', oldPgtos.map((o: any) => o.id))
    if (error) return reversao.falhar('Erro ao substituir os pagamentos: ' + error.message)
    reversao.adicionar('pagamentos anteriores', () => supabase.from('vendas_pagamento').insert(oldPgtos))
  }

  // 4. Parcelas em aberto: insere novas, atualiza existentes e só então apaga as removidas
  const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' })
  const parcelasNovas = (parcelas as any[]).filter(p => !p.id)
  if (parcelasNovas.length > 0) {
    const { data: ins, error } = await supabase.from('contas_a_receber').insert(parcelasNovas.map(par => ({
      cod_cliente: vendaAtual.cod_cliente || null,
      cod_venda: id,
      parcela: par.parcela,
      data_lancamento: hoje,
      data_vencimento: par.data_vencimento,
      valor: par.valor,
      historico: `Venda #${id}`,
      status: 'Em aberto',
      pago: false,
      inadimplente: false,
    }))).select('id')
    if (error) return reversao.falhar('Erro ao gravar as parcelas novas: ' + error.message)
    const ids = (ins || []).map((r: any) => r.id)
    reversao.adicionar('parcelas novas', () => supabase.from('contas_a_receber').delete().in('id', ids))
  }
  for (const par of parcelasComId) {
    const anterior = oldParcelaMap.get(Number(par.id)) as any
    const { data: upd, error } = await supabase.from('contas_a_receber').update({
      data_vencimento: par.data_vencimento,
      valor: par.valor,
      parcela: par.parcela,
    }).eq('id', par.id).eq('pago', false).select('id')
    if (error) return reversao.falhar(`Erro ao atualizar a parcela ${par.parcela || ''}: ` + error.message)
    if (!upd?.length) return reversao.falhar(`A parcela ${par.parcela || ''} foi paga enquanto você editava. Recarregue a página`, 409)
    reversao.adicionar(`parcela ${par.parcela || par.id}`, () => supabase.from('contas_a_receber').update({
      data_vencimento: anterior.data_vencimento, valor: anterior.valor, parcela: anterior.parcela,
    }).eq('id', par.id))
  }
  const parcelasMantidas  = new Set(parcelasComId.map(p => Number(p.id)))
  const parcelasRemovidas = oldParcelas.filter((p: any) => !parcelasMantidas.has(Number(p.id)))
  if (parcelasRemovidas.length > 0) {
    const { data: del, error } = await supabase.from('contas_a_receber')
      .delete().in('id', parcelasRemovidas.map((p: any) => p.id)).eq('pago', false).select('*')
    if (del?.length) reversao.adicionar('parcelas removidas', () => supabase.from('contas_a_receber').insert(del))
    if (error?.code === '23503') return reversao.falhar('Uma das parcelas removidas já tem recebimento registrado e não pode ser apagada', 409)
    if (error) return reversao.falhar('Erro ao remover parcelas: ' + error.message)
    if ((del || []).length !== parcelasRemovidas.length) {
      return reversao.falhar('Uma das parcelas removidas foi paga enquanto você editava. Recarregue a página', 409)
    }
  }

  // 5. Cabeçalho por último: só muda o total quando itens, pagamentos e parcelas já estão gravados
  const updVenda: any = { valor_total, forma_pagamento: (pagamentos as any[]).map(p => p.forma).join(', ') }
  if (observacao !== undefined) updVenda.observacao = observacao || null
  if (data) updVenda.data = data
  if (body.vendedor !== undefined) updVenda.vendedor = body.vendedor || null
  const { data: vendaGravada, error: errV } = await supabase.from('vendas').update(updVenda).eq('id', id).select('id')
  if (errV || !vendaGravada?.length) return reversao.falhar('Erro ao atualizar a venda: ' + (errV?.message || 'registro não encontrado'))

  // 6. Estoque: devolve o que estava na venda e baixa o que ficou. Falha vira aviso.
  const avisos: string[] = []
  await ajustarEstoque(supabase, [
    ...oldItens.map((i: any) => ({ cod_produto: i.cod_produto, produto: i.produto, delta: Number(i.quantidade) })),
    ...(itens as any[]).map(i => ({ cod_produto: i.cod_produto, produto: i.produto, delta: -Number(i.quantidade) })),
  ], avisos, `Venda #${id}`)

  return NextResponse.json({ ok: true, avisos })
}

// DELETE /api/vendas/[id] — cancelar venda com restauração de estoque
export async function DELETE(_req: NextRequest, { params }: { params: { id: string } }) {
  const supabase = await createServerSupabase()
  const { id } = params

  const [rVenda, rItens, rParcelas] = await Promise.all([
    supabase.from('vendas').select('id, situacao, cod_cliente, codigo_legado').eq('id', id).maybeSingle(),
    supabase.from('vendas_itens').select('cod_produto, produto, quantidade').eq('cod_venda', id),
    supabase.from('contas_a_receber').select('*').eq('cod_venda', id).eq('pago', false),
  ])
  const parcelasAbertas = rParcelas.data || []
  const rReceb = parcelasAbertas.length > 0
    ? await supabase.from('recebimentos').select('cod_conta, valor_recebido').in('cod_conta', parcelasAbertas.map((p: any) => p.id))
    : { data: [], error: null }
  const errCarga = rVenda.error || rItens.error || rParcelas.error || rReceb.error
  if (errCarga) return NextResponse.json({ erro: 'Erro ao carregar a venda (nada foi alterado): ' + errCarga.message }, { status: 500 })
  const venda = rVenda.data
  if (!venda) return NextResponse.json({ erro: 'Venda não encontrada' }, { status: 404 })
  // Cancelar de novo devolveria o estoque duas vezes
  if (venda.situacao === 'Cancelada') return NextResponse.json({ erro: 'Esta venda já está cancelada' }, { status: 409 })

  const recebidoPorConta = new Map<number, number>()
  for (const r of rReceb.data || []) {
    recebidoPorConta.set(Number(r.cod_conta), (recebidoPorConta.get(Number(r.cod_conta)) || 0) + Number(r.valor_recebido))
  }
  const temRecebimento = (p: any) => recebidoPorConta.has(Number(p.id)) || p.parcialmente_pago || Number(p.valor_pago) > 0
  const parciais  = parcelasAbertas.filter(temRecebimento)
  const apagaveis = parcelasAbertas.filter((p: any) => !temRecebimento(p))

  const reversao = new Reversao(`Venda #${id}`)

  // 1. Apagar só as parcelas sem nenhum recebimento (pagas e parciais ficam)
  if (apagaveis.length > 0) {
    const { data: del, error } = await supabase.from('contas_a_receber')
      .delete().in('id', apagaveis.map((p: any) => p.id)).eq('pago', false).select('*')
    if (error) return reversao.falhar('Erro ao remover as parcelas em aberto: ' + error.message)
    if (del?.length) reversao.adicionar('parcelas em aberto', () => supabase.from('contas_a_receber').insert(del))
  }

  // 2. Marcar como cancelada (só se ninguém cancelou no meio do caminho)
  const { data: cancelada, error: errCanc } = await supabase.from('vendas')
    .update({ situacao: 'Cancelada' }).eq('id', id)
    .or('situacao.is.null,situacao.neq.Cancelada').select('id')
  if (errCanc) return reversao.falhar('Erro ao cancelar a venda: ' + errCanc.message)
  if (!cancelada?.length) return NextResponse.json({ erro: 'Esta venda já está cancelada' }, { status: 409 })

  // 3. Venda cancelada: daqui em diante falha vira aviso
  const avisos: string[] = []
  for (const p of parciais) {
    const recebido = recebidoPorConta.get(Number(p.id)) ?? Number(p.valor_pago || 0)
    const saldo = p.parcialmente_pago ? Number(p.saldo_devedor_original || p.saldo_devedor || p.valor) : Number(p.valor)
    avisar(avisos, `Venda #${id}`, `A parcela ${p.parcela || p.id} já teve ${reais(recebido)} recebidos e foi mantida, com ${reais(saldo)} ainda em cobrança. Resolva em Contas a Receber.`)
  }

  await ajustarEstoque(
    supabase,
    (rItens.data || []).map((i: any) => ({ cod_produto: i.cod_produto, produto: i.produto, delta: Number(i.quantidade) })),
    avisos, `Venda #${id}`,
  )

  // Reverter crédito de troca usado nesta venda, se houver
  if (venda?.cod_cliente) {
    const { data: usoTroca } = await supabase
      .from('creditos_clientes')
      .select('id, valor')
      .eq('cod_cliente', venda.cod_cliente)
      .eq('tipo', 'uso_troca')
      .or(`descricao.ilike.%#${venda.codigo_legado || id}%`)
      .order('criado_em', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (usoTroca && usoTroca.valor > 0) {
      const { data: cli } = await supabase.from('clientes').select('credito_troca').eq('id', venda.cod_cliente).single()
      const saldoAtual = Number(cli?.credito_troca || 0)
      await Promise.all([
        supabase.from('clientes').update({ credito_troca: saldoAtual + usoTroca.valor }).eq('id', venda.cod_cliente),
        supabase.from('creditos_clientes').insert({
          cod_cliente: venda.cod_cliente,
          tipo: 'estorno_troca',
          valor: usoTroca.valor,
          descricao: `Estorno de crédito de troca — venda #${venda.codigo_legado || id} cancelada`,
        }),
      ])
    }
  }

  return NextResponse.json({ ok: true, avisos })
}
