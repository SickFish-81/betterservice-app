-- Rentals: make the invoices a tenancy missed because it was entered late.
--
-- Rent is invoiced IN ADVANCE by the morning run, which only looks at periods
-- starting within 3 days either side of today (rental_periods_due). A tenancy
-- entered more than 3 days after it started therefore never has its first
-- period(s) invoiced. Ben, 1 Dec 2026: "add a backfill please".
--
-- backfill_rental_agreement() makes those invoices, once, when asked: the
-- Rentals page offers it straight after a tenancy is saved with a start date
-- already gone. It is deliberately NOT part of the nightly run. If Craig
-- discards one of these invoices it stays discarded; the morning run would
-- otherwise re-make a missed month every night for ever.
--
-- Each invoice is made by generate_rental_invoice(), the same function the
-- morning run uses, so the money, wording and "already invoiced" check are
-- identical. Invoices land under Awaiting approval like any other, dated
-- today rather than back in the month they cover.
--
-- Not for arrears tenancies: rental_periods_due already charges every finished
-- arrears period from the start, so those catch up on their own.

create or replace function public.backfill_rental_agreement(p_agreement_id uuid)
returns setof public.invoices
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ag    public.rental_agreements;
  v_today date := (now() at time zone 'Pacific/Auckland')::date;
  v_ps    date;
  v_n     int := 0;
  v_inv   public.invoices;
begin
  if not is_owner() then raise exception 'Only an owner can make catch-up rent invoices'; end if;

  select * into v_ag from rental_agreements where id = p_agreement_id;
  if not found then raise exception 'No such tenancy'; end if;
  if v_ag.in_arrears then
    raise exception 'This tenancy is charged after use; its missed periods are invoiced automatically.';
  end if;
  if v_ag.on_hold then
    raise exception 'This tenancy is on hold. Take it off hold first.';
  end if;
  -- A start date a long way back is far more likely a typo than a year of
  -- unbilled rent. Those are a conversation, not a button.
  if v_ag.start_date < v_today - 366 then
    raise exception 'This tenancy started more than a year ago (%). Check the start date; old rent is best invoiced by hand.', v_ag.start_date;
  end if;

  loop
    v_ps := case when v_ag.period_days is not null
                 then v_ag.start_date + v_ag.period_days * v_n
                 else (v_ag.start_date + (v_n || ' months')::interval)::date
            end;
    -- Periods starting from 3 days ago onward are the morning run's.
    exit when v_ps > v_today - 4;
    exit when v_ag.end_date is not null and v_ps > v_ag.end_date;
    v_inv := public.generate_rental_invoice(p_agreement_id, v_ps);
    if v_inv.id is not null then
      -- generate_rental_invoice dates an invoice 3 days before its period,
      -- which for a catch-up month is weeks ago: already overdue the moment
      -- it's sent, and the overdue reminders would chase it at once. A
      -- catch-up invoice is issued TODAY; its due date follows (today + its
      -- terms), set by trg_invoice_due_date.
      if v_inv.issued_date < v_today then
        update invoices set issued_date = v_today where id = v_inv.id
        returning * into v_inv;
      end if;
      return next v_inv;
    end if;
    v_n := v_n + 1;
  end loop;
end;
$$;

comment on function public.backfill_rental_agreement(uuid) is
  'Owner only. Makes the in-advance rent invoices a tenancy missed because it was entered more than 3 days after its start. Run on request, never nightly.';

revoke all on function public.backfill_rental_agreement(uuid) from public, anon;
grant execute on function public.backfill_rental_agreement(uuid) to authenticated;

do $$
begin
  if has_function_privilege('anon', 'public.backfill_rental_agreement(uuid)', 'EXECUTE') then
    raise exception 'anon can run the rent backfill';
  end if;
end $$;
