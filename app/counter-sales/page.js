"use client";

// Betterservice — Counter Sale (Phase 3e): quick over-the-counter retail, no job card.
//
// PRINT, EMAIL, EDIT (2 Dec 2026, migration 0101). Ben: "counter sale email,
// edit, print invoice". Every sale in Recent sales can be:
//   * printed or downloaded as a TAX INVOICE (lib/counterSalePdf.js), drawn
//     from what is stored, so a reprint matches what the customer was given;
//   * emailed (send-counter-sale), to the customer's address or one typed in,
//     because a walk-in "Cash Sale" has none on file;
//   * edited, owners only: items, quantities, prices, customer and payment
//     method. update_counter_sale() puts the stock back and takes it again,
//     and reverses and re-posts the sale in the books on its original date.

import { useEffect, useState } from "react";
import { supabase } from "../../lib/supabaseClient";
import { PAYMENT_METHODS, DEFAULT_PAYMENT_METHOD } from "../../lib/paymentMethods";
import { buildCounterSalePdf, counterSaleFileName } from "../../lib/counterSalePdf";
import { pdfToBase64 } from "../../lib/invoicePdf";
import { useOwner } from "../RoleContext";

const input = "w-full rounded-lg border border-zinc-300 px-3 py-2.5 text-zinc-900 placeholder:text-zinc-400 focus:border-red-500 focus:outline-none focus:ring-2 focus:ring-red-100";
const btn = "rounded-lg bg-red-600 px-4 py-2.5 font-medium text-white transition hover:bg-red-700";
const money = (n) => "$" + Number(n || 0).toFixed(2);
const saleNo = (n) => "CS-" + String(n ?? 0).padStart(5, "0");
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const emptyLine = () => ({ part_id: "", description: "", qty: "1", price: "", q: "" });

// Shared by every parts picker in the app: match on name or SKU.
const partMatches = (p, term) => (p.name + " " + (p.sku || "")).toLowerCase().includes(term);

export default function CounterSalePage() {
  const [customers, setCustomers] = useState([]);
  const [parts, setParts] = useState([]);
  const [settings, setSettings] = useState(null);
  const [customerId, setCustomerId] = useState("");
  const [lines, setLines] = useState([emptyLine()]);
  const [method, setMethod] = useState(DEFAULT_PAYMENT_METHOD);
  const [recent, setRecent] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [done, setDone] = useState(null);
  const owner = useOwner();
  const [editing, setEditing] = useState(null);   // { id, sale_number } while changing a sale
  const [busy, setBusy] = useState(null);         // sale id with a print/email/edit load running
  const [emailFor, setEmailFor] = useState(null); // { id, sale_number, to }
  const [notice, setNotice] = useState(null);

  async function load() {
    setLoading(true);
    const { data: cust } = await supabase.from("customers").select("id, name, company_name, email, phone, address").order("name");
    setCustomers(cust || []);
    const cash = (cust || []).find((c) => c.name === "Cash Sale");
    setCustomerId((prev) => prev || (cash ? cash.id : ""));
    const { data: pr } = await supabase.from("parts").select("id, name, sku, unit_price, qty_on_hand").order("name");
    setParts(pr || []);
    const { data: st } = await supabase.from("shop_settings").select("*").eq("id", 1).single();
    setSettings(st || null);
    const { data: rec } = await supabase
      .from("counter_sales")
      .select("id, sale_number, total, payment_method, created_at, edited_at, last_emailed_at, last_emailed_to, customer_id, customers(name, email)")
      .order("created_at", { ascending: false })
      .limit(15);
    setRecent(rec || []);
    setLoading(false);
  }
  useEffect(() => { load(); }, []);

  function setLine(i, patch) { setLines((ls) => ls.map((l, idx) => (idx === i ? { ...l, ...patch } : l))); }
  function pickPart(i, partId) {
    if (!partId) { setLine(i, { part_id: "", price: "" }); return; }
    const p = parts.find((x) => x.id === partId);
    setLine(i, { part_id: partId, description: p?.name || "", price: p ? String(p.unit_price) : "" });
  }
  // Typing in a line's search box. Narrow to one part and it picks itself.
  function searchLine(i, q) {
    const term = q.trim().toLowerCase();
    if (!term) { setLine(i, { q }); return; }
    const hits = parts.filter((p) => partMatches(p, term));
    if (hits.length === 1) {
      const p = hits[0];
      setLine(i, { q, part_id: p.id, description: p.name, price: String(p.unit_price) });
      return;
    }
    // Drop a pick the search has filtered away, so the row never shows a hidden part.
    const sel = parts.find((x) => x.id === lines[i].part_id);
    if (sel && !hits.some((p) => p.id === sel.id)) {
      // Clear the description too, but only if it's still the name we auto-filled —
      // anything typed by hand is the operator's own and stays put.
      const wasAutoFilled = lines[i].description === sel.name;
      setLine(i, { q, part_id: "", price: "", ...(wasAutoFilled ? { description: "" } : {}) });
      return;
    }
    setLine(i, { q });
  }
  const addLine = () => setLines((ls) => [...ls, emptyLine()]);
  const removeLine = (i) => setLines((ls) => (ls.length > 1 ? ls.filter((_, idx) => idx !== i) : ls));

  const valid = lines.filter((l) => (l.description || l.part_id) && Number(l.qty) > 0 && Number(l.price) >= 0 && Number(l.qty) * Number(l.price) > 0);
  const subtotal = round2(valid.reduce((s, l) => s + Number(l.qty) * Number(l.price), 0));
  const gst = round2(subtotal * 0.15);
  const total = round2(subtotal + gst);

  async function complete() {
    setError(null); setDone(null);
    if (valid.length === 0) { setError("Add at least one item with a price."); return; }
    setSaving(true);
    const items = valid.map((l) => ({
      part_id: l.part_id || null,
      description: l.description || parts.find((p) => p.id === l.part_id)?.name || "Item",
      quantity: Math.max(0.01, round2(Number(l.qty))),
      unit_price: round2(l.price),
    }));
    if (editing) {
      if (!window.confirm(`Save the changes to ${saleNo(editing.sale_number)}?\n\nStock and the books are corrected to match. If the customer already has the invoice, send them the new one.`)) { setSaving(false); return; }
      const { data, error } = await supabase.rpc("update_counter_sale", {
        p_sale_id: editing.id, p_customer_id: customerId || null, p_items: items, p_method: method,
      });
      setSaving(false);
      if (error) { setError(error.message); return; }
      setNotice(`${saleNo(data.sale_number)} updated: now ${money(data.total)}.`);
      setDone({ ...data, sale_id: editing.id, method, edited: true });
      cancelEdit();
      load();
      return;
    }
    const { data, error } = await supabase.rpc("create_counter_sale", { p_customer_id: customerId || null, p_items: items, p_method: method });
    setSaving(false);
    if (error) { setError(error.message); return; }
    setDone({ ...data, method });
    setLines([emptyLine()]);
    load();
  }

  // ---- One stored sale, as the tax invoice draws it ----
  async function fetchSale(id) {
    const { data: sale, error: e1 } = await supabase
      .from("counter_sales")
      .select("id, sale_number, created_at, subtotal, gst, total, payment_method, customer_id, customers(name, company_name, email, phone, address)")
      .eq("id", id).single();
    if (e1) throw new Error(e1.message);
    const { data: items, error: e2 } = await supabase
      .from("counter_sale_items")
      .select("part_id, description, quantity, unit_price")
      .eq("sale_id", id);
    if (e2) throw new Error(e2.message);
    return { sale, customer: sale.customers, items: items || [] };
  }
  async function pdfFor(id) {
    const { sale, customer, items } = await fetchSale(id);
    return { sale, doc: await buildCounterSalePdf({ settings, sale, customer, items }) };
  }

  // Opens the tax invoice in a new tab to print. If the browser blocks the
  // tab (the iPad often does), it downloads instead.
  async function printSale(id) {
    setError(null); setBusy(id);
    try {
      const { sale, doc } = await pdfFor(id);
      const url = URL.createObjectURL(doc.output("blob"));
      const w = window.open(url, "_blank");
      if (!w) {
        const a = document.createElement("a");
        a.href = url; a.download = counterSaleFileName(sale); a.click();
      }
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (e) { setError("Couldn't make the invoice: " + (e?.message || e)); }
    setBusy(null);
  }

  function startEmail(r) {
    setError(null); setNotice(null);
    setEmailFor({ id: r.id, sale_number: r.sale_number, to: r.customers?.email || r.last_emailed_to || "" });
  }
  async function sendEmail() {
    const to = String(emailFor?.to || "").trim();
    if (!EMAIL_RE.test(to)) { setError("Type the email address to send it to."); return; }
    setError(null); setBusy(emailFor.id);
    try {
      const { doc } = await pdfFor(emailFor.id);
      const { data: { session } } = await supabase.auth.getSession();
      const { data: res, error: fErr } = await supabase.functions.invoke("send-counter-sale", {
        body: { saleId: emailFor.id, toEmail: to, pdfBase64: pdfToBase64(doc), accessToken: session?.access_token || null },
      });
      if (fErr || !res?.ok) {
        let detail = res?.error || fErr?.message || "The email didn't go.";
        try { if (fErr?.context?.json) { const b = await fErr.context.json(); if (b?.error) detail = b.error; } } catch (_e) {}
        setError(detail);
      } else {
        setNotice(`${saleNo(emailFor.sale_number)} emailed to ${res.to}.`);
        setEmailFor(null);
        load();
      }
    } catch (e) { setError("Couldn't send it: " + (e?.message || e)); }
    setBusy(null);
  }

  // Loads a stored sale into the form above. Saving then replaces it.
  async function startEdit(r) {
    setError(null); setNotice(null); setDone(null); setBusy(r.id);
    try {
      const { sale, items } = await fetchSale(r.id);
      setCustomerId(sale.customer_id || "");
      setMethod(sale.payment_method || DEFAULT_PAYMENT_METHOD);
      setLines(items.length
        ? items.map((it) => ({ part_id: it.part_id || "", description: it.description || "", qty: String(it.quantity), price: String(it.unit_price), q: "" }))
        : [emptyLine()]);
      setEditing({ id: sale.id, sale_number: sale.sale_number });
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (e) { setError("Couldn't load that sale: " + (e?.message || e)); }
    setBusy(null);
  }
  function cancelEdit() {
    setEditing(null);
    setLines([emptyLine()]);
    setMethod(DEFAULT_PAYMENT_METHOD);
    const cash = customers.find((c) => c.name === "Cash Sale");
    setCustomerId(cash ? cash.id : "");
  }

  return (
    <main className="mx-auto max-w-2xl px-4 py-8">
      <h1 className="text-3xl font-bold tracking-tight text-zinc-900">Counter Sale</h1>
      <p className="mt-1 text-zinc-600">Quick over-the-counter sale of parts &amp; accessories — no job card needed. Draws down stock and posts to your books.</p>

      {done && (
        <div className="mt-4 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900">
          <p className="font-medium">Sale {saleNo(done.sale_number)} {done.edited ? "updated" : "complete"} — {money(done.total)} ({done.method}).</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button onClick={() => printSale(done.sale_id)} disabled={busy === done.sale_id} className="rounded-md border border-emerald-300 bg-white px-3 py-1 text-xs font-medium text-emerald-800 hover:bg-emerald-100 disabled:opacity-50">Print invoice</button>
            <button onClick={() => { const r = recent.find((x) => x.id === done.sale_id); if (r) startEmail(r); }} className="rounded-md border border-emerald-300 bg-white px-3 py-1 text-xs font-medium text-emerald-800 hover:bg-emerald-100">Email invoice</button>
          </div>
        </div>
      )}

      {notice && !done && (
        <p className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-900">{notice}</p>
      )}

      {emailFor && (
        <div className="mt-4 rounded-xl border border-zinc-200 bg-white p-4 shadow-sm">
          <p className="text-sm font-medium text-zinc-900">Email the tax invoice for {saleNo(emailFor.sale_number)}</p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <input type="email" value={emailFor.to} onChange={(e) => setEmailFor({ ...emailFor, to: e.target.value })}
                   placeholder="customer@example.com" aria-label="Email address" className="min-w-0 flex-1 rounded-lg border border-zinc-300 px-3 py-2 text-sm" />
            <button onClick={sendEmail} disabled={busy === emailFor.id} className={btn + " py-2 text-sm disabled:opacity-50"}>{busy === emailFor.id ? "Sending…" : "Send"}</button>
            <button onClick={() => setEmailFor(null)} className="text-sm text-zinc-500 hover:underline">Cancel</button>
          </div>
          <p className="mt-1 text-xs text-zinc-500">Sends from accounts@betterservice.co.nz with the invoice attached as a PDF.</p>
        </div>
      )}

      {editing && (
        <div className="mt-4 flex flex-wrap items-center gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <span>Editing <strong>{saleNo(editing.sale_number)}</strong>. Change anything below, then save. Stock and the books are corrected to match.</span>
          <button onClick={cancelEdit} className="ml-auto text-sm font-medium underline">Cancel edit</button>
        </div>
      )}

      <div className="mt-5 flex flex-col gap-3 rounded-xl border border-zinc-200 bg-white p-5 shadow-sm">
        <label className="block">
          <span className="text-xs text-zinc-500">Customer</span>
          <select value={customerId} onChange={(e) => setCustomerId(e.target.value)} className={input}>
            {customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>

        <div className="flex flex-col gap-2">
          {lines.map((l, i) => (
            <div key={i} className="flex flex-wrap items-center gap-2">
              {(() => {
                const term = l.q.trim().toLowerCase();
                const shown = term ? parts.filter((p) => partMatches(p, term)) : parts;
                return (
                  <div className="flex min-w-0 flex-1 basis-full flex-col gap-1 sm:basis-0">
                    <input
                      value={l.q}
                      onChange={(e) => searchLine(i, e.target.value)}
                      placeholder="Search parts by name or SKU…"
                      aria-label="Search parts"
                      className="min-w-0 rounded-lg border border-zinc-300 px-2 py-2 text-sm placeholder:text-zinc-400"
                    />
                    <select value={l.part_id} onChange={(e) => pickPart(i, e.target.value)} className="min-w-0 rounded-lg border border-zinc-300 px-2 py-2 text-sm"
                            size={term && shown.length > 1 ? Math.min(shown.length + 1, 6) : undefined}>
                      <option value="">{term ? `Custom item — ${shown.length} match${shown.length === 1 ? "" : "es"}…` : "Custom item…"}</option>
                      {shown.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.qty_on_hand})</option>)}
                    </select>
                    {term && shown.length === 0 && <span className="text-xs text-amber-600">No parts match — type a description instead.</span>}
                  </div>
                );
              })()}
              <input value={l.description} onChange={(e) => setLine(i, { description: e.target.value })} placeholder="Description" className="min-w-0 flex-1 rounded-lg border border-zinc-300 px-2 py-2 text-sm" />
              <input value={l.qty} onChange={(e) => setLine(i, { qty: e.target.value })} type="number" min="0" step="0.01" aria-label="Quantity" className="w-14 rounded-lg border border-zinc-300 px-2 py-2 text-right text-sm" />
              <input value={l.price} onChange={(e) => setLine(i, { price: e.target.value })} type="number" min="0" step="0.01" placeholder="Price" aria-label="Unit price" className="w-20 rounded-lg border border-zinc-300 px-2 py-2 text-right text-sm" />
              <button type="button" onClick={() => removeLine(i)} aria-label="remove item" className="px-1 text-zinc-400 hover:text-red-500">✕</button>
            </div>
          ))}
          <button type="button" onClick={addLine} className="self-start text-sm font-medium text-red-600 hover:underline">+ add item</button>
        </div>

        <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-sm text-zinc-600">
          <span>Subtotal: <strong>{money(subtotal)}</strong></span>
          <span>GST: <strong>{money(gst)}</strong></span>
          <span>Total: <strong className="text-zinc-900">{money(total)}</strong></span>
        </div>

        {error && <p className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">{error}</p>}

        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-sm text-zinc-600">Payment
            <select value={method} onChange={(e) => setMethod(e.target.value)} className="rounded-lg border border-zinc-300 px-2 py-1.5 text-sm">
              {PAYMENT_METHODS.map((m) => <option key={m}>{m}</option>)}
            </select>
          </label>
          <button onClick={complete} disabled={saving || total <= 0} className={btn + " ml-auto disabled:opacity-50"}>{saving ? "Saving…" : editing ? `Save changes · ${money(total)}` : `Complete sale · ${money(total)}`}</button>
        </div>
      </div>

      <h2 className="mt-8 text-lg font-semibold text-zinc-900">Recent sales</h2>
      {loading ? (
        <p className="mt-2 text-zinc-500">Loading…</p>
      ) : recent.length === 0 ? (
        <p className="mt-2 rounded-xl border border-dashed border-zinc-300 bg-white p-4 text-sm text-zinc-500">No counter sales yet.</p>
      ) : (
        <div className="mt-2 overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-sm">
          {recent.map((r) => (
            <div key={r.id} className={"flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-zinc-100 px-4 py-2 text-sm last:border-0" + (editing?.id === r.id ? " bg-amber-50" : "")}>
              <div className="min-w-0">
                <p className="truncate text-zinc-800">{saleNo(r.sale_number)} <span className="text-zinc-400">· {r.customers?.name || "Cash Sale"}</span></p>
                <p className="text-xs text-zinc-400">
                  {new Date(r.created_at).toLocaleString("en-NZ")}{r.payment_method ? " · " + r.payment_method : ""}
                  {r.edited_at ? " · edited" : ""}
                  {r.last_emailed_at ? ` · emailed to ${r.last_emailed_to}` : ""}
                </p>
              </div>
              <div className="ml-auto flex shrink-0 items-center gap-3">
                <span className="font-medium text-zinc-900">{money(r.total)}</span>
                <button onClick={() => printSale(r.id)} disabled={busy === r.id} className="text-xs font-medium text-red-700 hover:underline disabled:opacity-50">Print</button>
                <button onClick={() => startEmail(r)} disabled={busy === r.id} className="text-xs font-medium text-red-700 hover:underline disabled:opacity-50">Email</button>
                {owner && <button onClick={() => startEdit(r)} disabled={busy === r.id} className="text-xs font-medium text-red-700 hover:underline disabled:opacity-50">Edit</button>}
              </div>
            </div>
          ))}
        </div>
      )}
    </main>
  );
}
