"use client";

// New Trade Me sale — a FLIP sale made on Trade Me (bikemountsnz), copied in
// by hand until the Trade Me API is connected.
//
// It becomes an ordinary FLIP order: next FLIP number, on the pack list, off
// the stock count, the same label sheet and GoSweetSpot booking, and into the
// books. What is different from a trade order:
//
//   * Prices are what the BUYER PAID on Trade Me, INCLUDING GST. The database
//     takes GST out (3/23), the same as a website sale.
//   * No invoice is emailed. Trade Me is the buyer's record of the sale.
//   * Trade Me's success fee and the Ping fee aren't recorded here. Trade Me
//     bills those separately, so they go in as an expense.
//
// This page cannot set a total. It sends quantities and prices; the database
// works out GST and the total (create_flip_trademe_order).

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { supabase } from "../../../lib/supabaseClient";
import { money, parseCents, centsToInput, nzToday } from "../../../lib/flipTrade";

const ORDER = ["flip-standard", "flip-g3", "flip-road", "flip-starter-pack", "tie-downs", "d-rings"];

// What each product sells for on Trade Me right now, GST inclusive, with free
// shipping on the chocks. Only a starting figure: the price box on the form
// can always be typed over. Update these when the listings' prices change.
const TRADE_ME_PRICES = {
  "flip-standard": 16500,
  "flip-g3": 19400,
  "flip-starter-pack": 28500,
  "d-rings": 2500,
};

const input = "w-full rounded-lg border border-zinc-300 px-2.5 py-2 text-sm text-zinc-900";
const card = "rounded-xl border border-zinc-200 bg-white p-4 shadow-sm";
const heading = "mb-3 text-[10px] font-bold uppercase tracking-[0.09em] text-zinc-400";

function Field({ label, required, children, hint }) {
  return (
    <label className="block">
      <span className="text-xs font-medium text-zinc-600">
        {label}{required && <span className="text-red-600"> *</span>}
      </span>
      <div className="mt-1">{children}</div>
      {hint && <span className="mt-0.5 block text-[11px] text-zinc-400">{hint}</span>}
    </label>
  );
}

export default function NewTradeMeSalePage() {
  const [products, setProducts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const [buyer, setBuyer] = useState("");
  const [listing, setListing] = useState("");
  const [soldOn, setSoldOn] = useState(nzToday());
  const [email, setEmail] = useState("");

  const [qty, setQty] = useState({});      // sku -> text
  const [price, setPrice] = useState({});  // sku -> text, incl GST

  const [collect, setCollect] = useState(false);
  const [ship, setShip] = useState({ name: "", phone: "", line1: "", suburb: "", city: "", postcode: "", note: "", rural: false });
  const [shipping, setShipping] = useState("0.00"); // what the buyer paid for shipping, incl GST
  const [paid, setPaid] = useState(true);

  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(null);

  useEffect(() => {
    (async () => {
      const { data, error: e } = await supabase.from("flip_trade_prices").select("sku, name");
      if (e) setError(e.message);
      const sorted = (data || []).slice().sort((a, b) => ORDER.indexOf(a.sku) - ORDER.indexOf(b.sku));
      setProducts(sorted);
      setPrice(Object.fromEntries(sorted.map((p) => [p.sku, centsToInput(TRADE_ME_PRICES[p.sku] ?? null)])));
      setLoading(false);
    })();
  }, []);

  // ---------------------------------------------------------- the order lines
  const lines = useMemo(() => products
    .map((p) => {
      const qText = String(qty[p.sku] ?? "").trim();
      if (qText === "" || qText === "0") return null;
      const q = /^\d+$/.test(qText) ? Number(qText) : NaN;
      return { sku: p.sku, name: p.name, qty: q, unit: parseCents(price[p.sku]) };
    })
    .filter(Boolean), [products, qty, price]);

  const goods = lines.reduce((s, l) => s + (Number.isInteger(l.qty) && l.unit ? l.qty * l.unit : 0), 0);
  const shippingCents = collect ? 0 : parseCents(shipping);
  const total = goods + (shippingCents || 0);
  // Same rule as the database: 3/23 of the GST-inclusive total.
  const gstIncluded = Math.round((total * 3) / 23);

  // ------------------------------------------------------------------- checks
  const problems = [];
  if (!buyer.trim()) problems.push("Enter the buyer's Trade Me name.");
  if (listing.trim() && !/^\d{6,12}$/.test(listing.replace(/\s/g, ""))) problems.push("The listing number is digits only, e.g. 6255967529.");
  if (email.trim() && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim())) problems.push("That email address doesn't look right. Leave it blank if you don't have it.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(soldOn)) problems.push("Set the date it sold.");
  else if (soldOn > nzToday()) problems.push("The sale date can't be in the future.");
  if (lines.length === 0) problems.push("Add at least one product.");
  for (const l of lines) {
    if (!Number.isInteger(l.qty) || l.qty < 1 || l.qty > 100) problems.push(`Quantity for ${l.name} must be a whole number from 1 to 100.`);
    else if (!l.unit) problems.push(`Type what the buyer paid for each ${l.name}.`);
  }
  if (!collect) {
    if (!ship.name.trim() || !ship.line1.trim() || !ship.city.trim()) problems.push("Fill in who it's going to, the street and the town or city.");
    if (!/^\d{4}$/.test(ship.postcode.trim())) problems.push("The delivery postcode must be 4 digits.");
    if (shippingCents === null) problems.push("Enter the shipping the buyer paid, or 0 for free shipping.");
  }

  async function create() {
    setError(null);
    if (problems.length) { setError(problems[0]); return; }

    // Entered twice by mistake is the likeliest error on a copy-in form. Same
    // buyer on the same listing in the last 30 days gets a second look.
    const listingId = listing.replace(/\s/g, "");
    if (listingId) {
      const since = new Date(Date.now() - 30 * 86400000).toISOString();
      const { data: dupes } = await supabase
        .from("flip_orders")
        .select("invoice_number")
        .eq("channel", "trademe")
        .ilike("trademe_buyer", buyer.trim())
        .eq("trademe_listing_id", listingId)
        .gte("created_at", since);
      if (dupes?.length && !window.confirm(
        `${buyer.trim()} already has a sale on listing ${listingId} (FLIP-${dupes.map((d) => d.invoice_number).join(", FLIP-")}). Enter this one as well?`)) return;
    }

    setSaving(true);
    const p_order = {
      buyer: buyer.trim(),
      listing_id: listingId,
      email: email.trim(),
      sold_on: soldOn,
      collect,
      deliver_to: collect
        ? { name: ship.name.trim(), phone: ship.phone.trim(), note: ship.note.trim() }
        : {
            name: ship.name.trim(), phone: ship.phone.trim(), line1: ship.line1.trim(), suburb: ship.suburb.trim(),
            city: ship.city.trim(), postcode: ship.postcode.trim(), note: ship.note.trim(), rural: ship.rural,
          },
      lines: lines.map((l) => ({ sku: l.sku, qty: String(l.qty), unit_incl: String(l.unit) })),
      shipping_incl: String(collect ? 0 : shippingCents),
      paid,
    };
    const { data, error: e } = await supabase.rpc("create_flip_trademe_order", { p_order });
    setSaving(false);
    if (e) { setError(e.message); return; }
    setDone(data);
  }

  // ------------------------------------------------------------------ done
  if (done) {
    const empty = Object.entries(done.stock_left || {}).filter(([, n]) => n === 0)
      .map(([sku]) => products.find((p) => p.sku === sku)?.name || sku);
    return (
      <main className="mx-auto max-w-2xl px-4 py-6 sm:py-8">
        <div className={`${card} border-l-[3px] border-l-green-600`}>
          <p className="text-lg font-extrabold text-zinc-900">FLIP-{done.invoice_number} created</p>
          <p className="mt-1 text-sm text-zinc-600">
            Trade Me sale to {buyer.trim()}: <b>{money(done.amount_total)}</b> including GST of {money(done.gst_amount)}
            {paid ? ", paid." : ", awaiting payment."}
          </p>
          {empty.length > 0 && (
            <p className="mt-2 text-sm font-semibold text-amber-700">
              The stock count for {empty.join(", ")} is now 0. Check the shelf before it's packed.
            </p>
          )}
          <div className="mt-4 flex flex-wrap gap-3">
            <Link href={`/flip-orders/${done.invoice_number}/label`} target="_blank"
              className="rounded-lg border border-zinc-300 px-3 py-2 text-sm font-medium text-zinc-700 hover:bg-zinc-50">
              Print label &amp; pick ticket
            </Link>
            <Link href="/flip-orders" className="rounded-lg bg-red-600 px-3 py-2 text-sm font-medium text-white hover:bg-red-700">
              Back to FLIP orders
            </Link>
          </div>
        </div>
      </main>
    );
  }

  // ------------------------------------------------------------------ form
  return (
    <main className="mx-auto max-w-3xl px-4 py-6 sm:py-8">
      <Link href="/flip-orders" className="text-sm text-zinc-600 underline">← FLIP orders</Link>
      <h1 className="mt-3 text-xl font-bold tracking-tight text-zinc-900 sm:text-2xl">New Trade Me sale</h1>
      <p className="mt-1 text-sm text-zinc-600">
        Copy the sale in from Trade Me (My Trade Me → Selling → Sold). Prices are what the buyer paid, including GST. No invoice is emailed.
      </p>

      {loading ? <p className="mt-6 text-zinc-500">Loading…</p> : (
        <div className="mt-5 space-y-4">
          {/* --------------------------------------------------- Trade Me */}
          <section className={card}>
            <p className={heading}>The sale on Trade Me</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Buyer's Trade Me name" required>
                <input className={input} value={buyer} onChange={(e) => setBuyer(e.target.value)} />
              </Field>
              <Field label="Listing number" hint="Digits only, e.g. 6255967529">
                <input inputMode="numeric" className={input} value={listing} onChange={(e) => setListing(e.target.value)} />
              </Field>
              <Field label="Date it sold" required>
                <input type="date" max={nzToday()} className={input} value={soldOn} onChange={(e) => setSoldOn(e.target.value)} />
              </Field>
              <Field label="Buyer's email" hint="If Trade Me shows it. Optional">
                <input type="email" className={input} value={email} onChange={(e) => setEmail(e.target.value)} />
              </Field>
            </div>
          </section>

          {/* --------------------------------------------------- products */}
          <section className={card}>
            <p className={heading}>What they bought — price each, including GST</p>
            <div className="space-y-2">
              {products.map((p) => {
                const unit = parseCents(price[p.sku]);
                const q = Number(qty[p.sku] || 0);
                return (
                  <div key={p.sku} className="flex flex-wrap items-center gap-2 border-b border-zinc-100 pb-2 last:border-0">
                    <span className="min-w-0 flex-1 text-sm text-zinc-900">{p.name}</span>
                    <input
                      inputMode="numeric" placeholder="0" aria-label={`Quantity of ${p.name}`}
                      value={qty[p.sku] ?? ""} onChange={(e) => setQty({ ...qty, [p.sku]: e.target.value })}
                      className="w-16 rounded-lg border border-zinc-300 px-2 py-1.5 text-right text-sm"
                    />
                    <span className="text-xs text-zinc-400">×</span>
                    <label className="flex items-center gap-1 text-sm text-zinc-500">
                      $
                      <input
                        inputMode="decimal" placeholder="price" aria-label={`Price of ${p.name} including GST`}
                        value={price[p.sku] ?? ""} onChange={(e) => setPrice({ ...price, [p.sku]: e.target.value })}
                        className="w-24 rounded-lg border border-zinc-300 px-2 py-1.5 text-right text-sm"
                      />
                    </label>
                    <span className="w-20 text-right text-sm font-medium text-zinc-900">
                      {q > 0 && unit ? money(q * unit) : ""}
                    </span>
                  </div>
                );
              })}
            </div>
          </section>

          {/* ------------------------------------------------- deliver to */}
          <section className={card}>
            <p className={heading}>Deliver to — from the sale's delivery address</p>
            <label className="mb-3 flex items-center gap-2 text-sm text-zinc-800">
              <input type="checkbox" checked={collect} onChange={(e) => setCollect(e.target.checked)} />
              Buyer picks up (no courier)
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={collect ? "Name" : "Name on the label"} required={!collect} hint={collect ? "Leave blank to use their Trade Me name" : undefined}>
                <input className={input} value={ship.name} onChange={(e) => setShip({ ...ship, name: e.target.value })} />
              </Field>
              <Field label="Phone" hint={collect ? undefined : "The courier uses it if they can't find the place"}>
                <input className={input} value={ship.phone} onChange={(e) => setShip({ ...ship, phone: e.target.value })} />
              </Field>
              {!collect && (
                <>
                  <Field label="Street address" required>
                    <input className={input} value={ship.line1} onChange={(e) => setShip({ ...ship, line1: e.target.value })} />
                  </Field>
                  <Field label="Suburb">
                    <input className={input} value={ship.suburb} onChange={(e) => setShip({ ...ship, suburb: e.target.value })} />
                  </Field>
                  <Field label="Town or city" required>
                    <input className={input} value={ship.city} onChange={(e) => setShip({ ...ship, city: e.target.value })} />
                  </Field>
                  <Field label="Postcode" required>
                    <input inputMode="numeric" maxLength={4} className={input} value={ship.postcode} onChange={(e) => setShip({ ...ship, postcode: e.target.value })} />
                  </Field>
                </>
              )}
            </div>
            {!collect && (
              <label className="mt-3 flex items-center gap-2 text-sm text-zinc-800">
                <input type="checkbox" checked={ship.rural} onChange={(e) => setShip({ ...ship, rural: e.target.checked })} />
                Rural delivery address
              </label>
            )}
            <div className="mt-3">
              <Field label={collect ? "Note" : "Delivery instructions"} hint={collect ? undefined : "Printed big on the label, e.g. Leave at the shed"}>
                <input className={input} value={ship.note} onChange={(e) => setShip({ ...ship, note: e.target.value })} />
              </Field>
            </div>
            {!collect && (
              <div className="mt-3 max-w-xs">
                <Field label="Shipping the buyer paid" hint="Including GST. 0 for free shipping (the chocks)">
                  <input inputMode="decimal" className={input} value={shipping} onChange={(e) => setShipping(e.target.value)} />
                </Field>
              </div>
            )}
          </section>

          {/* ---------------------------------------------------- payment */}
          <section className={card}>
            <p className={heading}>Payment</p>
            <label className="flex items-center gap-2 text-sm text-zinc-800">
              <input type="checkbox" checked={paid} onChange={(e) => setPaid(e.target.checked)} />
              The buyer has paid (Ping, or cash on pick-up)
            </label>
            {!paid && (
              <p className="mt-2 text-xs text-zinc-500">It will show as awaiting payment, with a Mark paid button, until you mark it paid.</p>
            )}
          </section>

          {/* ----------------------------------------------------- totals */}
          <section className={`${card} sticky bottom-3`}>
            <div className="grid grid-cols-[1fr_auto] gap-y-1 text-sm">
              <span className="text-zinc-600">Products</span><span className="text-right">{money(goods)}</span>
              {!collect && (<><span className="text-zinc-600">Shipping</span><span className="text-right">{shippingCents === null ? "—" : shippingCents === 0 ? "Free" : money(shippingCents)}</span></>)}
              <span className="font-bold text-zinc-900">Total the buyer paid</span><span className="text-right font-bold">{money(total)}</span>
              <span className="text-xs text-zinc-500">includes GST of</span><span className="text-right text-xs text-zinc-500">{money(gstIncluded)}</span>
            </div>
            {error && <p className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{error}</p>}
            <button onClick={create} disabled={saving || problems.length > 0}
              className="mt-3 w-full rounded-lg bg-red-600 px-3 py-2.5 text-sm font-semibold text-white transition hover:bg-red-700 disabled:opacity-40">
              {saving ? "Saving…" : "Add Trade Me sale"}
            </button>
            {problems.length > 0 && !error && (
              <p className="mt-2 text-center text-xs text-zinc-500">{problems[0]}</p>
            )}
          </section>
        </div>
      )}
    </main>
  );
}
