// send-counter-sale: email a counter sale's tax invoice to the customer.
//
// Ben, 2 Dec 2026: "counter sale email, edit, print invoice". The Counter Sale
// page draws the tax invoice (lib/counterSalePdf.js, the same file it prints)
// and hands it here as base64 with the address to send to. This function:
//
//   * checks the caller may send invoices (current_staff_can_send), as
//     send-invoice and send-payment-reminder do;
//   * reads the sale itself, server side: the subject, the amount in the email
//     and the record it updates come from the database, not from the page;
//   * sends from accounts@ with the shop's BCC, like job invoices;
//   * logs every attempt in email_log, sent or failed (kind counter_sale,
//     counter_sale_id), so it shows on the Emails report and in bounce tracking;
//   * stamps counter_sales.last_emailed_at / _to ONLY if Resend accepted it.
//
// The address can be typed on the page, because a walk-in "Cash Sale" has none
// on file and the customer at the counter is the one who knows it.

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
function json(obj: unknown, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}
function esc(s: unknown) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") || "";
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const MAX_PDF_B64 = 4_000_000; // ~3 MB of PDF; a counter sale is tens of KB

async function svc(path: string, opts: RequestInit = {}) {
  return fetch(`${SUPABASE_URL}${path}`, {
    ...opts,
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json", ...(opts.headers || {}) },
  });
}
async function logEmail(row: Record<string, unknown>) {
  try {
    await svc("/rest/v1/email_log", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(row) });
  } catch (_) { /* best effort: never undo an email that has gone */ }
}
function userIdFromToken(t: string): string | null {
  try {
    const p = JSON.parse(atob(t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return p?.sub ?? null;
  } catch { return null; }
}
const saleNo = (n: number) => "CS-" + String(n ?? 0).padStart(5, "0");
const money = (n: number) => "$" + Number(n || 0).toFixed(2);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const body = await req.json().catch(() => ({}));
    const { saleId, toEmail, pdfBase64, accessToken } = body as {
      saleId?: string; toEmail?: string; pdfBase64?: string; accessToken?: string;
    };
    if (!saleId || !/^[0-9a-f-]{36}$/i.test(saleId)) return json({ error: "Which sale?" }, 400);
    const to = String(toEmail ?? "").trim().toLowerCase();
    if (!EMAIL_RE.test(to)) return json({ error: "That email address doesn't look right." }, 400);
    if (!pdfBase64 || typeof pdfBase64 !== "string" || pdfBase64.length > MAX_PDF_B64 || !pdfBase64.startsWith("JVBER")) {
      return json({ error: "The invoice PDF didn't come through. Try again." }, 400);
    }

    const token = accessToken || (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    if (!token) return json({ error: "Not signed in." }, 401);
    const chk = await fetch(`${SUPABASE_URL}/rest/v1/rpc/current_staff_can_send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, apikey: ANON_KEY, "Content-Type": "application/json" },
      body: "{}",
    });
    const canSend = chk.ok ? await chk.json() : false;
    if (canSend !== true) return json({ error: "Not authorised: only staff who can send invoices can do this." }, 403);
    const actor = userIdFromToken(token);

    const sres = await svc(`/rest/v1/counter_sales?id=eq.${saleId}&select=id,sale_number,total,customer_id,customers(name,company_name)`);
    const sale = sres.ok ? (await sres.json())[0] : null;
    if (!sale) return json({ error: "No such counter sale." }, 404);

    const stres = await svc("/rest/v1/shop_settings?id=eq.1&select=business_name,phone,invoice_bcc");
    const st = (stres.ok ? (await stres.json())[0] : null) || {};
    const business = st.business_name || "Betterservice ATV";
    const bccRaw = String(st.invoice_bcc ?? "").trim();
    const bcc = EMAIL_RE.test(bccRaw) ? bccRaw : "";
    const cust = sale.customers || {};
    const walkIn = !cust.name || cust.name === "Cash Sale";
    const first = walkIn ? "there" : String(cust.name).split(/[ ,]/)[0];
    const no = saleNo(sale.sale_number);
    const subject = `Your tax invoice ${no} — ${business}`;
    const html =
      `<p>Hi ${esc(first)},</p>` +
      `<p>Thanks for your purchase. Your tax invoice ${esc(no)} for ${esc(money(sale.total))} is attached as a PDF. It's already paid; this copy is for your records.</p>` +
      `<p>Any questions, just reply to this email or call Craig on ${esc(st.phone || "021 0832 7787")}.</p>` +
      `<p>Cheers,<br/>${esc(business)}</p>`;

    let emailId: string | null = null;
    let emailError: string | null = null;
    const apiKey = Deno.env.get("RESEND_API_KEY");
    if (!apiKey) emailError = "RESEND_API_KEY is not set.";
    else {
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: `${business} <accounts@betterservice.co.nz>`,
          to: [to],
          ...(bcc ? { bcc: [bcc] } : {}),
          subject, html,
          attachments: [{ filename: `Tax-invoice-${no}.pdf`, content: pdfBase64 }],
        }),
      });
      const data = await r.json().catch(() => ({} as Record<string, string>));
      if (!r.ok) emailError = data?.message || "Resend rejected the send.";
      else emailId = data.id ?? null;
    }

    await logEmail({
      kind: "counter_sale", subject, to_email: to, bcc_email: emailId ? (bcc || null) : null,
      customer_id: sale.customer_id, counter_sale_id: sale.id, sent_by: actor,
      resend_id: emailId, status: emailId ? "accepted" : "failed",
      error: emailError ? String(emailError).slice(0, 2000) : null,
    });

    if (!emailId) return json({ ok: false, error: emailError || "The email didn't go." }, 502);

    const up = await svc(`/rest/v1/counter_sales?id=eq.${sale.id}`, {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ last_emailed_at: new Date().toISOString(), last_emailed_to: to }),
    });
    return json({ ok: true, to, recorded: up.ok, from: "accounts@betterservice.co.nz" });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
