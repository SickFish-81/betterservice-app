-- B76 duplicate (11 Dec 2026).
--
-- Craig, email "Change", 11 Dec: two Honda TRX420FM records with key B76 under
-- Betterservice sales; he circled the 19 Nov one (from the stock import) to go.
-- It holds the stock entry and job #221 (made after his email), so those move
-- onto the 3 Dec record (job #206) first, then the circled record is deleted.
-- The kept record says 2009, the deleted one said 2008: Craig to check.

do $$
declare
  v_keep uuid := '5711d33a-290d-4d44-a646-8187f770276c';
  v_drop uuid := '655d8882-6c87-4ee1-9c96-c7308ae3ffb2';
begin
  if exists (select 1 from public.machines where id = v_drop and upper(key_number) = 'B76')
     and exists (select 1 from public.machines where id = v_keep and upper(key_number) = 'B76') then
    update public.job_cards   set machine_id = v_keep where machine_id = v_drop;
    update public.stock_items set machine_id = v_keep where machine_id = v_drop;
    delete from public.machines where id = v_drop;
  end if;
end $$;
