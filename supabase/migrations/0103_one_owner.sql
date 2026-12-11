-- One owner for the shop's own bikes (11 Dec 2026).
--
-- Craig, email "Change", 11 Dec: "can you please somehow put all the
-- betterservice bikes under the same owner". Sales Prep Betterservice (5 bikes,
-- 6 jobs), Betterservice wrecking (Big Red 300) and the TRX500FA filed under
-- Craig Barrett (a shop bike, Ben 11 Dec) move to Betterservice sales. None of
-- them has invoices.
--
-- Sales Prep is what ticked Presale on new jobs (0091), so Betterservice sales
-- takes that over (Ben, 11 Dec); staff can untick it on a job.
--
-- The two emptied owner records go, only if nothing points at them any more.
-- Craig Barrett stays: that's Craig himself.

update public.customers set presale_default = true
 where id = '2d371f9a-9478-4519-8c7e-c9623de7195b';

update public.job_cards set customer_id = '2d371f9a-9478-4519-8c7e-c9623de7195b'
 where customer_id in ('034c30fe-3e8c-4c46-a4a3-1b10b4a76c40', '6357b664-caf0-48fc-a695-d3cbac07c582')
    or machine_id = '77adedee-7d58-4e0a-b6f6-8c5fa597b17a';

update public.machines set customer_id = '2d371f9a-9478-4519-8c7e-c9623de7195b'
 where customer_id in ('034c30fe-3e8c-4c46-a4a3-1b10b4a76c40', '6357b664-caf0-48fc-a695-d3cbac07c582')
    or id = '77adedee-7d58-4e0a-b6f6-8c5fa597b17a';

delete from public.customers c
 where c.id in ('034c30fe-3e8c-4c46-a4a3-1b10b4a76c40', '6357b664-caf0-48fc-a695-d3cbac07c582')
   and not exists (select 1 from public.machines x          where x.customer_id = c.id)
   and not exists (select 1 from public.job_cards x         where x.customer_id = c.id)
   and not exists (select 1 from public.invoices x          where x.customer_id = c.id)
   and not exists (select 1 from public.credit_notes x      where x.customer_id = c.id)
   and not exists (select 1 from public.booking_requests x  where x.customer_id = c.id)
   and not exists (select 1 from public.hires x             where x.customer_id = c.id)
   and not exists (select 1 from public.invoice_reminders x where x.customer_id = c.id)
   and not exists (select 1 from public.rental_agreements x where x.customer_id = c.id)
   and not exists (select 1 from public.counter_sales x     where x.customer_id = c.id)
   and not exists (select 1 from public.email_log x         where x.customer_id = c.id)
   and not exists (select 1 from public.sms_messages x      where x.customer_id = c.id)
   and not exists (select 1 from public.stock_items x       where x.hire_customer_id = c.id or x.sold_to_customer_id = c.id);
