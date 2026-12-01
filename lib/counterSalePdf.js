// counterSalePdf.js — a counter sale as a tax invoice, for printing and emailing.
//
// A counter sale used to have one document: a plain receipt, downloadable only
// in the moment the sale was rung up. Ben, 2 Dec 2026: "counter sale email,
// edit, print invoice". This draws the same sale as a proper TAX INVOICE from
// what is stored, so a reprint next month matches what the customer was given,
// and the email and the printout are the same file.
//
// Same rules as invoicePdf.js, which it follows deliberately: the shop's GST
// number, the buyer's name (and address, which a tax invoice over $1,000 must
// carry), quantity and unit price in their own columns, descriptions that wrap
// rather than truncate. It differs in one way that matters: a counter sale is
// paid at the counter, so it says how it was paid instead of when it is due.
//
// No React and no Supabase: plain data in, a jsPDF document out.

import { loadLogo, drawLogo } from "./pdfLogo";
import { usePdfFont } from "./pdfFont";

export const saleNo = (n) => "CS-" + String(n ?? 0).padStart(5, "0");
export const counterSaleFileName = (sale) => `Tax-invoice-${saleNo(sale?.sale_number)}.pdf`;

const LEFT = 20;
const RIGHT = 190;
const PAGE_H = 297;
const BOTTOM = 255;
const LOGO_W = 34;
const LOGO_RATIO = 730 / 900;

const money = (v) => {
  const n = Number(v ?? 0);
  return (n < 0 ? "-$" : "$") + Math.abs(n).toFixed(2);
};
const qtyLabel = (q) => {
  const n = Number(q ?? 0);
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
};

/**
 * @param {object} a
 * @param {object} a.settings  shop_settings row
 * @param {object} a.sale      counter_sales row: sale_number, created_at, subtotal, gst, total, payment_method
 * @param {object} a.customer  customers row, or null for a walk-in (Cash Sale)
 * @param {object[]} a.items   counter_sale_items: description, quantity, unit_price
 */
export async function buildCounterSalePdf({ settings, sale, customer, items }) {
  const { jsPDF } = await import("jspdf");
  const doc = new jsPDF();
  await usePdfFont(doc);
  const logo = await loadLogo("/logo.png", LOGO_W);
  let y = 20;

  drawLogo(doc, logo, RIGHT - LOGO_W, 14, LOGO_W, LOGO_W * LOGO_RATIO);

  doc.setFontSize(18);
  doc.text(settings?.business_name || "Betterservice ATV", LEFT, y); y += 7;
  doc.setFontSize(10);
  if (settings?.address) { doc.text(settings.address, LEFT, y); y += 5; }
  if (settings?.phone) { doc.text("Ph: " + settings.phone, LEFT, y); y += 5; }
  doc.text("GST #: " + (settings?.gst_number || "-"), LEFT, y);
  y = Math.max(y + 12, 14 + LOGO_W * LOGO_RATIO + 8);

  doc.setFontSize(14);
  doc.text("TAX INVOICE  " + saleNo(sale?.sale_number), LEFT, y); y += 8;
  doc.setFontSize(10);
  // The day it was sold, in New Zealand, not the day it is reprinted.
  const sold = sale?.created_at
    ? new Date(sale.created_at).toLocaleDateString("en-NZ", { timeZone: "Pacific/Auckland" })
    : new Date().toLocaleDateString("en-NZ");
  doc.text("Date: " + sold, LEFT, y); y += 6;

  // A walk-in sale stays "Cash sale"; a named customer gets the same block an
  // invoice gets, company first when there is one.
  const walkIn = !customer || customer.name === "Cash Sale";
  if (walkIn) {
    doc.text("Customer: Cash sale", LEFT, y); y += 5;
  } else {
    const company = String(customer.company_name ?? "").trim();
    doc.text("Customer: " + (company || customer.name || ""), LEFT, y); y += 5;
    if (company && customer.name) { doc.text("Attn: " + customer.name, LEFT, y); y += 5; }
    for (const raw of String(customer.address ?? "").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      for (const part of doc.splitTextToSize(line, 90)) { doc.text(part, LEFT + 4, y); y += 5; }
    }
    const phone = String(customer.phone ?? "").trim();
    const email = String(customer.email ?? "").trim();
    if (phone) { doc.text("Ph: " + phone, LEFT + 4, y); y += 5; }
    if (email) { doc.text(email, LEFT + 4, y); y += 5; }
  }
  y += 5;

  const QTY_X = 128, UNIT_X = 152, DESC_W = 100, LINE_H = 5;
  const header = () => {
    doc.setFontSize(9); doc.setTextColor(110);
    doc.text("Description", LEFT, y);
    doc.text("Qty", QTY_X, y, { align: "right" });
    doc.text("Unit", UNIT_X, y, { align: "right" });
    doc.text("Amount", RIGHT, y, { align: "right" });
    doc.setTextColor(0); doc.setFontSize(10);
    y += 2; doc.line(LEFT, y, RIGHT, y); y += 6;
  };
  header();
  for (const it of items || []) {
    const lines = doc.splitTextToSize(String(it.description || "Item"), DESC_W);
    if (y + lines.length * LINE_H > BOTTOM) { doc.addPage(); y = 20; header(); }
    doc.text(lines, LEFT, y);
    doc.text(qtyLabel(it.quantity), QTY_X, y, { align: "right" });
    doc.text(money(it.unit_price), UNIT_X, y, { align: "right" });
    doc.text(money(Number(it.quantity) * Number(it.unit_price)), RIGHT, y, { align: "right" });
    y += lines.length * LINE_H + 1;
  }

  if (y > BOTTOM - 30) { doc.addPage(); y = 20; }
  y += 2; doc.line(120, y, RIGHT, y); y += 6;
  doc.text("Subtotal", 120, y); doc.text(money(sale?.subtotal), RIGHT, y, { align: "right" }); y += 5;
  doc.text("GST 15%", 120, y); doc.text(money(sale?.gst), RIGHT, y, { align: "right" }); y += 6;
  doc.setFontSize(12);
  doc.text("Total", 120, y); doc.text(money(sale?.total), RIGHT, y, { align: "right" }); y += 9;
  doc.setFontSize(10);
  doc.text("Paid at the counter" + (sale?.payment_method ? " — " + sale.payment_method : ""), LEFT, y); y += 6;
  doc.text("Thanks for your business!", LEFT, y);

  const pages = doc.getNumberOfPages();
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i);
    if (pages > 1) {
      doc.setFontSize(8); doc.setTextColor(140);
      doc.text(`Page ${i} of ${pages}`, RIGHT, PAGE_H - 14, { align: "right" });
      doc.setTextColor(0); doc.setFontSize(10);
    }
  }
  return doc;
}
