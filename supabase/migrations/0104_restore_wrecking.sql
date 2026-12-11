-- Betterservice wrecking stays its own owner (Ben, 11 Dec 2026).
--
-- 0103 moved the Big Red 300 to Betterservice sales and deleted the emptied
-- "Betterservice wrecking" record. Ben: wrecking should stay. The record comes
-- back with its old id, name and created date (it had no jobs, invoices or
-- other links), and the Big Red goes back to it.

insert into public.customers (id, name, created_at)
values ('6357b664-caf0-48fc-a695-d3cbac07c582', 'Betterservice wrecking ', '2026-09-07 01:46:10.588628+00')
on conflict (id) do nothing;

update public.machines set customer_id = '6357b664-caf0-48fc-a695-d3cbac07c582'
 where id = 'e298b035-6044-440c-846c-46dadd2e1ed4'
   and not exists (select 1 from public.job_cards where machine_id = 'e298b035-6044-440c-846c-46dadd2e1ed4');
