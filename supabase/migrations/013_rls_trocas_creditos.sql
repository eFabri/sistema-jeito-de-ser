-- 013_rls_trocas_creditos.sql
-- Corrige "new row violates row-level security policy for table vendas_trocas".
--
-- Causa: vendas_trocas, vendas_trocas_itens e creditos_clientes estavam com RLS
-- habilitado e NENHUMA policy -> todo acesso via sessão do usuário (anon key +
-- JWT) era negado. A 001 criou policies para as tabelas de venda mas esqueceu
-- estas.
--
-- Mesmo padrão das tabelas irmãs (vendas, vendas_itens, vendas_pagamento):
-- somente usuários autenticados; anon continua sem acesso. RLS permanece ligado.
-- Idempotente.

alter table vendas_trocas        enable row level security;
alter table vendas_trocas_itens  enable row level security;
alter table creditos_clientes    enable row level security;

drop policy if exists "Acesso autenticado" on vendas_trocas;
create policy "Acesso autenticado" on vendas_trocas
  for all to authenticated
  using (auth.role() = 'authenticated')
  with check (auth.role() = 'authenticated');

drop policy if exists "Acesso autenticado" on vendas_trocas_itens;
create policy "Acesso autenticado" on vendas_trocas_itens
  for all to authenticated
  using (auth.role() = 'authenticated')
  with check (auth.role() = 'authenticated');

drop policy if exists "Acesso autenticado" on creditos_clientes;
create policy "Acesso autenticado" on creditos_clientes
  for all to authenticated
  using (auth.role() = 'authenticated')
  with check (auth.role() = 'authenticated');
