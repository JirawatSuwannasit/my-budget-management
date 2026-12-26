-- Opening repayments are explicit principal repaid before app tracking began.
-- They are not cash transactions or invented payment history.
alter table public.debts
  add column if not exists opening_paid_amount numeric(14,2) not null default 0
    check (opening_paid_amount >= 0);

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
    if new.opening_paid_amount > new.original_amount then
      raise exception using errcode = 'P0001', message = 'DEBT_OPENING_PAID_EXCEEDS_PRINCIPAL';
    end if;
    new.remaining_balance := greatest(0, new.original_amount - new.opening_paid_amount - coalesce((
      select sum(p.amount)
      from public.debt_payments p
      where p.debt_id = new.id and p.user_id = new.user_id
    ), 0));
  end if;
  return new;
end;
$$;

-- A legacy debt could have been entered with an original principal and an
-- independently supplied lower opening balance. Preserve that difference as
-- an explicitly displayed opening repayment, without making up payment dates.
-- If a balance is higher than the ledger can explain, stop rather than guess.
do $$
begin
  if exists (
    select 1 from public.debts d
    where d.type = 'interest_free'
      and d.remaining_balance > greatest(0, d.original_amount - d.opening_paid_amount - coalesce((
        select sum(p.amount) from public.debt_payments p where p.debt_id = d.id and p.user_id = d.user_id
      ), 0))
  ) then
    raise exception 'An interest-free debt has a balance above its ledger-derived amount; reconcile it before migrating';
  end if;
end;
$$;

update public.debts d
set opening_paid_amount = d.original_amount - d.remaining_balance - coalesce((
  select sum(p.amount) from public.debt_payments p where p.debt_id = d.id and p.user_id = d.user_id
), 0)
where d.type = 'interest_free' and d.opening_paid_amount = 0
  and d.remaining_balance < greatest(0, d.original_amount - coalesce((
    select sum(p.amount) from public.debt_payments p where p.debt_id = d.id and p.user_id = d.user_id
  ), 0));

-- Revoke direct RPC execution; these functions only run through triggers.
revoke all on function public.derive_interest_free_debt_balance() from public, anon, authenticated;
