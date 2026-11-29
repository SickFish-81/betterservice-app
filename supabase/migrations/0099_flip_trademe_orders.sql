-- FLIP sales made on Trade Me, entered by hand.
--
-- Craig sells FLIP on Trade Me as bikemountsnz. Those sales never reached the
-- FLIP order list, so they weren't on the pack list, didn't come off the stock
-- count and weren't in the books. Until the Trade Me API is connected, Craig
-- (or Ben) copies each sale in from Trade Me at /flip-orders/trademe.
--
-- A Trade Me order is a third channel beside 'web' and 'trade':
--
--   * Prices are what the BUYER paid, GST INCLUSIVE, as on Trade Me. GST is
--     3/23 of the total, the same rule as a website sale.
--   * No invoice is emailed. Trade Me is the buyer's record of the sale.
--   * It may not be paid yet (Ping not through, or cash on pick-up), so it
--     can sit as awaiting payment and be marked paid, like a trade invoice.
--   * Trade Me's success fee and the Ping fee are NOT posted here. Trade Me
--     bills them separately; they go in as an expense, like Stripe's fees.
--
-- The buyer's Trade Me name and the listing number are kept so a sale can be
-- matched back to Trade Me, and so the API, when it comes, can tell which
-- sales are already in.

-- ------------------------------------------------------------ the channel
alter table public.flip_orders drop constraint if exists flip_orders_channel_known;
alter table public.flip_orders
  add constraint flip_orders_channel_known check (channel in ('web', 'trade', 'trademe'));

comment on column public.flip_orders.channel is
  '''web'' = paid through the website and Stripe. ''trade'' = entered by hand by an owner at trade prices. ''trademe'' = sold on Trade Me (bikemountsnz), entered by hand.';

alter table public.flip_orders
  add column if not exists trademe_buyer      text,
  add column if not exists trademe_listing_id text;

comment on column public.flip_orders.trademe_buyer is
  'Trade Me orders only: the buyer''s Trade Me member name.';
comment on column public.flip_orders.trademe_listing_id is
  'Trade Me orders only: the listing number the item was bought from.';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'flip_orders_trademe_fields') then
    alter table public.flip_orders
      add constraint flip_orders_trademe_fields check (
        (channel = 'trademe') = (trademe_buyer is not null)
        and (trademe_listing_id is null or trademe_listing_id ~ '^\d{6,12}$'));
  end if;
end $$;

-- ----------------------------------------------------------- the way in
create or replace function public.create_flip_trademe_order(p_order jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_buyer     text    := btrim(coalesce(p_order->>'buyer', ''));
  v_listing   text    := nullif(regexp_replace(coalesce(p_order->>'listing_id', ''), '\s', '', 'g'), '');
  v_ship      jsonb   := coalesce(p_order->'deliver_to', '{}'::jsonb);
  v_lines     jsonb   := coalesce(p_order->'lines', '[]'::jsonb);
  v_collect   boolean := coalesce(p_order->>'collect', 'false') = 'true';
  v_paid      boolean := coalesce(p_order->>'paid', 'false') = 'true';
  v_email     text    := nullif(lower(btrim(coalesce(p_order->>'email', ''))), '');
  v_name      text    := btrim(coalesce(v_ship->>'name', ''));
  v_phone     text    := nullif(btrim(coalesce(v_ship->>'phone', '')), '');
  v_sold_on   date;
  v_today     date    := (now() at time zone 'Pacific/Auckland')::date;
  v_created   timestamptz := now();
  v_line      jsonb;
  v_sku       text;
  v_qty       integer;
  v_unit      integer;
  v_pname     text;
  v_items     jsonb   := '[]'::jsonb;
  v_goods     bigint  := 0;
  v_ship_inc  integer := 0;
  v_total     bigint;
  v_gst       integer;
  v_postcode  text;
  v_address   jsonb;
  v_session   text;
  v_invoice   bigint;
  v_left      jsonb   := '{}'::jsonb;
  v_remaining integer;
begin
  if not public.is_owner() then
    raise exception 'Only an owner can enter a Trade Me sale.' using errcode = '42501';
  end if;

  -- ---- the Trade Me side
  if v_buyer = '' then
    raise exception 'Enter the buyer''s Trade Me name.';
  end if;
  v_buyer := left(v_buyer, 60);
  if v_listing is not null and v_listing !~ '^\d{6,12}$' then
    raise exception 'The listing number is the digits only, e.g. 6255967529.';
  end if;
  if v_email is not null and v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'That email address doesn''t look right. Leave it blank if you don''t have it.';
  end if;

  -- ---- when it sold. Defaults to today; a sale entered a few days late is
  -- dated the day it sold, so it lands in the right GST period.
  if nullif(p_order->>'sold_on', '') is not null then
    v_sold_on := (p_order->>'sold_on')::date;
    if v_sold_on > v_today then
      raise exception 'The sale date can''t be in the future.';
    end if;
    if v_sold_on < v_today - 90 then
      raise exception 'That sale date is more than 90 days ago. Check it.';
    end if;
    if v_sold_on < v_today then
      -- Midday NZ on the day it sold: unambiguous in both timezones.
      v_created := (v_sold_on + time '12:00') at time zone 'Pacific/Auckland';
    end if;
  end if;

  -- ---- where it goes
  if v_collect then
    if v_name = '' then v_name := v_buyer; end if;
    v_address := jsonb_build_object(
      'formatted', null, 'postcode', null, 'rural', false, 'ruralWhy', null,
      'note', nullif(btrim(coalesce(v_ship->>'note', '')), ''),
      'typed', true, 'collect', true);
  else
    v_postcode := btrim(coalesce(v_ship->>'postcode', ''));
    if v_name = '' or coalesce(btrim(v_ship->>'line1'), '') = '' or coalesce(btrim(v_ship->>'city'), '') = '' then
      raise exception 'Fill in who it is going to, the street, and the town or city.';
    end if;
    if v_postcode !~ '^\d{4}$' then
      raise exception 'The delivery postcode must be 4 digits.';
    end if;
    v_address := jsonb_build_object(
      'formatted', concat_ws(', ',
          btrim(v_ship->>'line1'),
          nullif(btrim(coalesce(v_ship->>'suburb', '')), ''),
          btrim(v_ship->>'city') || ' ' || v_postcode,
          'New Zealand'),
      'postcode', v_postcode,
      'rural',    coalesce(v_ship->>'rural', 'false') = 'true',
      'ruralWhy', case when coalesce(v_ship->>'rural', 'false') = 'true' then 'declared' end,
      'note',     nullif(btrim(coalesce(v_ship->>'note', '')), ''),
      'typed',    true,
      'collect',  false);
  end if;

  -- ---- what sold, at what the buyer paid (GST inclusive)
  if jsonb_typeof(v_lines) <> 'array' or jsonb_array_length(v_lines) = 0 then
    raise exception 'Add at least one product.';
  end if;

  for v_line in select value from jsonb_array_elements(v_lines) loop
    v_sku := v_line->>'sku';
    select tp.name into v_pname from flip_trade_prices tp where tp.sku = v_sku;
    if not found then
      raise exception 'Unknown product: %', coalesce(v_sku, '(none)');
    end if;
    if coalesce(v_line->>'qty', '') !~ '^\d+$' then
      raise exception 'Quantity for % must be a whole number.', v_pname;
    end if;
    v_qty := (v_line->>'qty')::integer;
    if v_qty < 1 or v_qty > 100 then
      raise exception 'Quantity for % must be between 1 and 100.', v_pname;
    end if;
    if coalesce(v_line->>'unit_incl', '') !~ '^\d+$' then
      raise exception 'Enter what the buyer paid for each %, including GST.', v_pname;
    end if;
    v_unit := (v_line->>'unit_incl')::integer;
    if v_unit < 1 then
      raise exception 'The price for % can''t be zero.', v_pname;
    end if;

    v_goods := v_goods + v_unit::bigint * v_qty;
    v_items := v_items || jsonb_build_array(jsonb_build_object(
      'sku', v_sku, 'name', v_pname, 'qty', v_qty,
      'unit_amount', v_unit,
      'unit_ex_gst', round(v_unit / 1.15)::integer));
  end loop;

  -- ---- shipping the buyer paid on Trade Me (0 = free shipping or pick-up)
  if not v_collect then
    if coalesce(p_order->>'shipping_incl', '0') !~ '^\d+$' then
      raise exception 'Enter the shipping the buyer paid in cents, or 0 for free shipping.';
    end if;
    v_ship_inc := coalesce(nullif(p_order->>'shipping_incl', ''), '0')::integer;
  end if;

  -- ---- money: GST is 3/23 of the inclusive total, as on a website sale
  v_total := v_goods + v_ship_inc;
  v_gst   := round(v_total * 3 / 23.0)::integer;

  v_session := 'trademe_' || replace(gen_random_uuid()::text, '-', '');

  insert into flip_orders (
    session_id, created_at, name, email, phone, country, address, items,
    amount_total, shipping_amount, stock_taken, emailed,
    channel, paid_at, amount_ex_gst, gst_amount, shipping_ex_gst,
    trademe_buyer, trademe_listing_id)
  values (
    v_session, v_created, v_name, v_email, v_phone, 'NZ', v_address, v_items,
    v_total::integer, v_ship_inc, false, false,
    'trademe',
    -- Already paid: counted as paid the day it sold (Ping pays at purchase).
    case when v_paid then v_created end,
    (v_total - v_gst)::integer, v_gst,
    v_ship_inc - round(v_ship_inc * 3 / 23.0)::integer,
    v_buyer, v_listing)
  returning invoice_number into v_invoice;

  -- ---- stock, through the same function as every other sale
  for v_line in select value from jsonb_array_elements(v_items) loop
    select public.flip_take_stock(v_line->>'sku', (v_line->>'qty')::integer) into v_remaining;
    v_left := v_left || jsonb_build_object(v_line->>'sku', v_remaining);
  end loop;
  update flip_orders set stock_taken = true where session_id = v_session;

  return jsonb_build_object(
    'session_id',     v_session,
    'invoice_number', v_invoice,
    'amount_total',   v_total,
    'gst_amount',     v_gst,
    'stock_left',     v_left);
end;
$$;

comment on function public.create_flip_trademe_order(jsonb) is
  'How an owner enters a FLIP sale made on Trade Me. Prices in cents INCLUDING GST, as the buyer paid; GST and totals are worked out here.';

revoke all on function public.create_flip_trademe_order(jsonb) from public, anon;
grant execute on function public.create_flip_trademe_order(jsonb) to authenticated;

-- ------------------------------------------------------------- the books
-- Same as 0090, with Trade Me sales handled like trade invoices: owed
-- (Accounts Receivable) when entered, banked when marked paid. If it was paid
-- before it was entered, both post at once.
create or replace function public.flip_ledger_post(p_session text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  o        public.flip_orders%rowtype;
  v_no     text;
  v_total  numeric;
  v_gst    numeric;
  v_ex     numeric;
  v_lines  jsonb;
  v_owed   boolean;
begin
  select * into o from flip_orders where session_id = p_session;
  if not found then return; end if;
  if o.session_id like 'cs_test_%' then return; end if;
  if coalesce(o.amount_total, 0) <= 0 then return; end if;

  v_no    := 'FLIP-' || o.invoice_number;
  v_total := round(o.amount_total / 100.0, 2);
  -- Orders that are owed before they are paid.
  v_owed  := o.channel in ('trade', 'trademe');

  -- ---- the sale
  if not exists (select 1 from journal_entries je
                  where je.source_type = 'flip_sale' and je.source_id = o.ledger_id
                    and not exists (select 1 from journal_entries r where r.reverses_entry_id = je.id)) then
    if v_owed then
      -- The database already worked these out once; the books take the
      -- stored figures rather than re-deriving them.
      v_gst := round(coalesce(o.gst_amount, 0) / 100.0, 2);
      v_ex  := round(coalesce(o.amount_ex_gst, o.amount_total - coalesce(o.gst_amount, 0)) / 100.0, 2);
      v_lines := jsonb_build_array(jsonb_build_object('account_code', '110', 'debit', v_total,
                   'memo', v_no || ' ' || case when o.channel = 'trademe'
                                                then 'Trade Me ' || coalesce(o.trademe_buyer, '')
                                                else coalesce(o.bill_to->>'business', '') end));
    else
      v_gst := case when o.country = 'AU' then 0 else round(round(o.amount_total * 3 / 23.0) / 100.0, 2) end;
      v_ex  := v_total - v_gst;
      v_lines := jsonb_build_array(jsonb_build_object('account_code', '100', 'debit', v_total,
                   'memo', v_no || ' ' || coalesce(o.name, '')));
    end if;
    if v_ex <> 0 then v_lines := v_lines || jsonb_build_object('account_code', '450', 'credit', v_ex); end if;
    if v_gst > 0 then v_lines := v_lines || jsonb_build_object('account_code', '200', 'credit', v_gst); end if;

    perform post_entry((o.created_at at time zone 'Pacific/Auckland')::date,
                       v_no || case o.channel when 'trade' then ' (trade invoice)'
                                              when 'trademe' then ' (Trade Me sale)'
                                              else ' (website sale)' end,
                       'flip_sale', o.ledger_id, v_lines);
  end if;

  -- ---- an owed order being paid
  if v_owed and o.paid_at is not null
     and not exists (select 1 from journal_entries je
                      where je.source_type = 'flip_payment' and je.source_id = o.ledger_id
                        and not exists (select 1 from journal_entries r where r.reverses_entry_id = je.id)) then
    perform post_entry((o.paid_at at time zone 'Pacific/Auckland')::date,
                       v_no || ' paid',
                       'flip_payment', o.ledger_id,
                       jsonb_build_array(
                         jsonb_build_object('account_code', '100', 'debit', v_total, 'memo', v_no),
                         jsonb_build_object('account_code', '110', 'credit', v_total, 'memo', v_no)));
  end if;
end;
$$;

comment on function public.flip_ledger_post(text) is
  'Posts a FLIP order (sale, and payment for a trade invoice or Trade Me sale) to the ledger. Idempotent. Skips Stripe test orders.';

revoke all on function public.flip_ledger_post(text) from public, anon, authenticated;

-- ------------------------------------------------------------------ checks
do $$
begin
  if has_function_privilege('anon', 'public.create_flip_trademe_order(jsonb)', 'EXECUTE') then
    raise exception 'anon can enter a Trade Me sale';
  end if;
  if not has_function_privilege('authenticated', 'public.create_flip_trademe_order(jsonb)', 'EXECUTE') then
    raise exception 'owners cannot enter a Trade Me sale';
  end if;
  if has_function_privilege('authenticated', 'public.flip_ledger_post(text)', 'EXECUTE') then
    raise exception 'signed-in users can post FLIP orders to the books themselves';
  end if;
  if exists (select 1 from flip_orders where channel <> 'trademe' and trademe_buyer is not null) then
    raise exception 'a non-Trade Me order has Trade Me fields';
  end if;
end $$;
