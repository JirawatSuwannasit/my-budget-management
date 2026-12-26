-- Interest-free debt balances are a projection of the complete payment ledger.
-- Keep the existing remaining_balance column so all consumers (dashboard,
-- upcoming, reports and legacy finance RPCs) share the same authoritative value.
-- Other debt types keep their existing balance/interest semantics.

create index if not exists debt_payments_debt_user_idx
  on public.debt_payments (debt_id, user_id);

create or replace function public.derive_interest_free_debt_balance()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog
as $$
begin
  if new.type = 'interest_free' then
    -- Ignore direct/stale remaining_balance assignments, including the legacy
    -- incremental debit/credit in the finance transaction RPCs. The subsequent
    -- ledger insert/delete synchronizes the actual amount in that transaction.
    new.remaining_balance := greatest(0, new.original_amount - coalesce((
      select sum(p.amount)
      from public.debt_payments p
      where p.debt_id = new.id and p.user_id = new.user_id
    ), 0));
  end if;
  return new;
end;
$$;

create or replace function public.refresh_interest_free_debt_on_payment()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog
as $$
declare
  v_old_debt uuid;
  v_old_user uuid;
  v_new_debt uuid;
  v_new_user uuid;
  v_debt record;
begin
  if tg_op <> 'INSERT' then
    v_old_debt := old.debt_id;
    v_old_user := old.user_id;
  end if;
  if tg_op <> 'DELETE' then
    v_new_debt := new.debt_id;
    v_new_user := new.user_id;
    -- Do not let an authenticated writer attach a payment to another owner's
    -- debt. Both the check and subsequent updates honor the existing RLS.
    perform 1 from public.debts d
      where d.id = v_new_debt and d.user_id = v_new_user;
    if not found then
      raise exception using errcode = 'P0001', message = 'FINANCE_INVALID_REFERENCE';
    end if;
  end if;

  if tg_op = 'UPDATE' then
    if old.debt_id = new.debt_id and old.user_id = new.user_id
       and old.amount = new.amount then
      return null;
    end if;
  end if;

  -- Lock affected debt rows before recomputing, in a consistent order. NO KEY
  -- UPDATE is compatible with the FK's key-share lock on concurrent inserts.
  -- The following UPDATE invokes the balance trigger with the latest ledger.
  -- Handle both parents when a payment is moved to another debt.
  for v_debt in
    select d.id, d.user_id from public.debts d
    where d.type = 'interest_free' and (
      (d.id = v_old_debt and d.user_id = v_old_user) or
      (d.id = v_new_debt and d.user_id = v_new_user)
    )
    order by d.id
    for no key update
  loop
    update public.debts
      set remaining_balance = remaining_balance
      where id = v_debt.id and user_id = v_debt.user_id;
  end loop;

  return null;
end;
$$;

-- Trigger functions are not user-callable RPCs.
revoke all on function public.derive_interest_free_debt_balance() from public, anon, authenticated;
revoke all on function public.refresh_interest_free_debt_on_payment() from public, anon, authenticated;

drop trigger if exists derive_interest_free_debt_balance on public.debts;
create trigger derive_interest_free_debt_balance
  before insert or update on public.debts
  for each row execute function public.derive_interest_free_debt_balance();

drop trigger if exists refresh_interest_free_debt_on_payment on public.debt_payments;
create trigger refresh_interest_free_debt_on_payment
  after insert or update or delete on public.debt_payments
  for each row execute function public.refresh_interest_free_debt_on_payment();

-- Reconcile only existing interest-free debts that actually differ from their
-- recorded payments. Never change a payment, cash account or other debt type.
update public.debts d
set remaining_balance = d.remaining_balance
where d.type = 'interest_free'
  and d.remaining_balance is distinct from greatest(0, d.original_amount - coalesce((
    select sum(p.amount) from public.debt_payments p
    where p.debt_id = d.id and p.user_id = d.user_id
  ), 0));
