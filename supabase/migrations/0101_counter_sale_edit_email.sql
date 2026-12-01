-- Counter sales: edit after the sale, and email/print them as tax invoices.
--
-- Ben, 2 Dec 2026: "counter sale email, edit, print invoice". Until now a
-- counter sale could only be downloaded as a receipt in the moment it was
-- made. Chosen: buttons on each sale in Recent sales, and Edit can change
-- everything - items, quantities, prices, customer and payment method - with
-- stock and the books corrected to match.
--
-- update_counter_sale() is the one way to change a sale. It:
--   1. puts back the stock the old lines took,
--   2. replaces the lines and takes the stock for the new ones,
--   3. recomputes subtotal, GST (15% on the subtotal, as create_counter_sale
--      does) and total,
--   4. reverses the sale's ledger entry and posts the corrected one, both on
--      the ORIGINAL sale date, so the sale stays in the period it was made in.
-- Owner only: it rewrites money already in the books.
--
-- Direct writes to counter_sales and counter_sale_items are revoked. Every
-- write now goes through create_counter_sale or update_counter_sale, so the
-- stock and the ledger can't be bypassed by editing a row.

alter table public.counter_sales
  add column if not exists edited_at       timestamptz,
  add column if not exists edited_by       uuid references public.staff(id),
  add column if not exists last_emailed_at timestamptz,
  add column if not exists last_emailed_to text;

comment on column public.counter_sales.edited_at is 'When the sale was last changed with update_counter_sale. Null = as originally rung up.';
comment on column public.counter_sales.last_emailed_at is 'When its tax invoice was last emailed (send-counter-sale), and to whom in last_emailed_to.';

alter table public.email_log
  add column if not exists counter_sale_id uuid references public.counter_sales(id) on delete set null;

create or replace function public.update_counter_sale(
  p_sale_id uuid, p_customer_id uuid, p_items jsonb, p_method text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sale  public.counter_sales;
  v_cust  uuid;
  v_staff uuid;
  v_sub   numeric := 0;
  v_gst   numeric;
  v_total numeric;
  v_date  date;
  v_lines jsonb;
  v_e     uuid;
  l       jsonb;
  r       record;
  v_part  uuid;
  v_qty   numeric;
  v_price numeric;
  v_desc  text;
begin
  if not is_owner() then raise exception 'Only an owner can change a counter sale'; end if;

  select * into v_sale from counter_sales where id = p_sale_id for update;
  if not found then raise exception 'No such counter sale'; end if;

  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'A sale needs at least one item. To cancel a sale, refund it instead.';
  end if;
  for l in select * from jsonb_array_elements(p_items) loop
    v_qty   := round(coalesce((l->>'quantity')::numeric, 0), 2);
    v_price := coalesce((l->>'unit_price')::numeric, 0);
    if v_qty <= 0 then raise exception 'Every item needs a quantity above zero'; end if;
    if v_price < 0 then raise exception 'A price can''t be negative'; end if;
    v_sub := v_sub + round(v_qty * v_price, 2);
  end loop;
  v_sub := round(v_sub, 2);
  if v_sub <= 0 then raise exception 'Sale total must be greater than zero'; end if;
  v_gst   := round(v_sub * 0.15, 2);
  v_total := round(v_sub + v_gst, 2);

  v_cust  := coalesce(p_customer_id, v_sale.customer_id,
                      (select id from customers where name = 'Cash Sale' limit 1));
  select id into v_staff from staff where lower(email) = lower(auth.email()) limit 1;
  v_date  := (v_sale.created_at at time zone 'Pacific/Auckland')::date;

  -- 1. Put the old lines' stock back.
  for r in select part_id, quantity from counter_sale_items where sale_id = p_sale_id and part_id is not null loop
    update parts set qty_on_hand = qty_on_hand + r.quantity where id = r.part_id;
  end loop;
  delete from counter_sale_items where sale_id = p_sale_id;

  -- 2. The new lines, and their stock.
  for l in select * from jsonb_array_elements(p_items) loop
    v_part  := nullif(l->>'part_id', '')::uuid;
    v_qty   := round(coalesce((l->>'quantity')::numeric, 0), 2);
    v_price := coalesce((l->>'unit_price')::numeric, 0);
    v_desc  := coalesce(nullif(btrim(l->>'description'), ''), 'Item');
    insert into counter_sale_items (sale_id, part_id, description, quantity, unit_price)
      values (p_sale_id, v_part, v_desc, v_qty, v_price);
    if v_part is not null then
      update parts set qty_on_hand = qty_on_hand - v_qty where id = v_part;
    end if;
  end loop;

  -- 3. The sale itself.
  update counter_sales
     set customer_id = v_cust, subtotal = v_sub, gst = v_gst, total = v_total,
         payment_method = nullif(p_method, ''), edited_at = now(), edited_by = v_staff
   where id = p_sale_id;

  -- 4. The books: reverse what stands, post the corrected sale, same date.
  for v_e in
    select je.id from journal_entries je
     where je.source_type = 'counter_sale' and je.source_id = p_sale_id
       and not exists (select 1 from journal_entries x where x.reverses_entry_id = je.id)
  loop
    perform reverse_entry(v_e, v_date,
      'Corrected: counter sale #' || lpad(v_sale.sale_number::text, 5, '0'));
  end loop;
  v_lines := jsonb_build_array(
    jsonb_build_object('account_code', '100', 'debit', v_total),
    jsonb_build_object('account_code', '410', 'credit', v_sub));
  if v_gst > 0 then v_lines := v_lines || jsonb_build_object('account_code', '200', 'credit', v_gst); end if;
  perform post_entry(v_date, 'Counter sale #' || lpad(v_sale.sale_number::text, 5, '0') || ' (corrected)',
                     'counter_sale', p_sale_id, v_lines);

  return jsonb_build_object('sale_id', p_sale_id, 'sale_number', v_sale.sale_number,
                            'subtotal', v_sub, 'gst', v_gst, 'total', v_total);
end;
$$;

comment on function public.update_counter_sale(uuid, uuid, jsonb, text) is
  'Owner only. Replaces a counter sale''s customer, lines and payment method, and corrects stock and the ledger (reversal + repost on the original date).';

revoke all on function public.update_counter_sale(uuid, uuid, jsonb, text) from public, anon;
grant execute on function public.update_counter_sale(uuid, uuid, jsonb, text) to authenticated;

-- Writes only through the two functions. Reading stays as it was.
revoke insert, update, delete, truncate on public.counter_sales      from authenticated, anon;
revoke insert, update, delete, truncate on public.counter_sale_items from authenticated, anon;

do $$
begin
  if has_function_privilege('anon', 'public.update_counter_sale(uuid, uuid, jsonb, text)', 'EXECUTE') then
    raise exception 'anon can edit counter sales';
  end if;
  if has_table_privilege('authenticated', 'public.counter_sales', 'UPDATE') then
    raise exception 'signed-in users can still rewrite counter_sales directly';
  end if;
  if not has_table_privilege('authenticated', 'public.counter_sales', 'SELECT') then
    raise exception 'staff can no longer read counter sales';
  end if;
end $$;
