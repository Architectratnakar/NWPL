/**
 * Printable GST documents: tax invoice (A4), credit note for a return (A4), small receipt (80 mm thermal).
 *  - GST per line with each product's own rate (prices are GST-inclusive).
 *  - Place of supply = buyer's state (courier address → profile address → seller's state).
 *  - Same state as the seller → CGST + SGST, other state → IGST.
 *  - Seller = the franchise when it has its own GSTIN, otherwise the company (Plan settings → Company & invoice).
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { getSettings, type CompanySettings } from '../lib/settings';
import { amountInWords, findState, splitTax, stateFromGstin, taxByRate, taxLines, taxTotals } from '../lib/gst';
import { currentPrices, CREDIT_NOTE } from './orders';
import { notFound } from '../lib/http';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const inr = (v: unknown) => '₹' + Number(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const num2 = (v: unknown) => Number(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const istDate = (d?: Date | string | null) => (d ? new Date(d).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' }) : '—');
const istTime = (d?: Date | string | null) => (d ? new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
type Addr = Record<string, string | undefined>;
const addrText = (a: Addr | null | undefined) => (a ? [a.line1, a.line2, a.city, a.state, a.pincode].filter(Boolean).join(', ') : '');

/** How the order was paid, in words (never card or UPI numbers) */
export function paymentText(p?: { gateway: string; gatewayRef: string | null; raw: unknown } | null) {
  if (!p) return '—';
  const raw = (p.raw ?? {}) as Record<string, string>;
  const ref = raw.reference ? ` · Ref ${raw.reference}` : '';
  switch (p.gateway) {
    case 'OFFICE_CASH': return 'Cash at office';
    case 'OFFICE_UPI': return `UPI at office${ref}`;
    case 'OFFICE_CARD': return `Card at office${ref}`;
    case 'OFFICE_BANK': return `Bank transfer${ref}${raw.paidOn ? ` · ${raw.paidOn}` : ''}`;
    case 'OFFICE_CHEQUE': return `Cheque${ref}${raw.bank ? ` · ${raw.bank}` : ''}${raw.paidOn ? ` · ${raw.paidOn}` : ''}`;
    case 'BILLING_WALLET': return raw.payerCode ? `Billing wallet of ${raw.payerName} (${raw.payerCode})` : 'Billing wallet';
    case 'RAZORPAY': return `Online (Razorpay)${raw.paymentId ? ` · ${raw.paymentId}` : ''}${raw.method ? ` · ${raw.method}` : ''}`;
    case 'DEMO': return 'Demo payment (no money taken)';
    case 'CASH_FRANCHISE': return 'Cash';
    default: return p.gateway.startsWith('FRANCHISE_') ? `${p.gateway.replace('FRANCHISE_', '').toLowerCase()} at franchise` : p.gateway;
  }
}

/** Everything a GST document needs, worked out from the order */
export async function invoiceData(orderId: string) {
  const o = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      items: { include: { product: true }, orderBy: { id: 'asc' } },
      member: { include: { user: { select: { mobile: true, email: true } } } },
      franchise: { select: { code: true, name: true, gstin: true, address: true, mobile: true } },
      payments: { where: { status: { in: ['SUCCESS', 'REFUNDED'] } }, orderBy: { createdAt: 'asc' } },
    },
  });
  if (!o) throw notFound('Order');
  const { values: s } = await getSettings();
  const c: CompanySettings = s.company;
  const pkg = o.packageId ? await prisma.package.findUnique({ where: { id: o.packageId } }) : null;

  // seller
  const fAddr = (o.franchise?.address ?? {}) as Addr;
  const franchiseSells = !!o.franchise?.gstin;
  const seller = franchiseSells
    ? { name: o.franchise!.name, gstin: o.franchise!.gstin!, address: addrText(fAddr), phone: o.franchise!.mobile, email: '', cin: '', state: findState(fAddr.state) ?? stateFromGstin(o.franchise!.gstin) }
    : { name: c.legalName, gstin: c.gstin, address: [c.addressLine1, c.addressLine2, c.city, c.state, c.pincode].filter(Boolean).join(', '), phone: c.phone, email: c.email, cin: c.cin, state: findState(c.state) ?? stateFromGstin(c.gstin) };

  // buyer + place of supply
  const ship = (o.shipping ?? {}) as Addr;
  const profile = (o.member?.address ?? {}) as Addr;
  const courier = ship.mode === 'COURIER' || (!!ship.line1 && ship.mode !== 'COUNTER');
  const buyerAddr = courier ? ship : profile;
  const pos = (courier ? findState(ship.state) : null) ?? findState(profile.state) ?? seller.state;
  const interState = !!(pos && seller.state && pos.code !== seller.state.code);

  // old package orders kept 0 on each product: share the total by current DP
  const allZero = o.items.every((i) => Number(i.unitPrice) === 0);
  const dp = allZero ? await currentPrices(o.items.map((i) => i.productId)) : null;
  const lines = taxLines(o.items.map((i) => ({ qty: i.qty, unitPrice: i.unitPrice, gstRate: i.gstRate, weight: dp ? Number(dp.get(i.productId)?.dp ?? 0) * i.qty : undefined })), o.grandTotal);
  const rows = o.items.map((i, k) => ({ item: i, ...lines[k], ...splitTax(lines[k].tax, interState) }));
  const totals = taxTotals(lines);
  const split = splitTax(totals.tax, interState);
  const pay = o.payments[0] ?? null;
  const raw = (pay?.raw ?? {}) as Record<string, string>;
  let billedBy = 'Online';
  if (o.franchiseId) billedBy = `Franchise ${o.franchise?.name ?? ''} (${o.franchise?.code ?? ''})`;
  else if (raw.source === 'OFFICE') billedBy = `Office${raw.billedByName ? ` · ${raw.billedByName}` : ''}`;
  else if (raw.source === 'MEMBER_FOR_OTHER') billedBy = `Online · ordered and paid by ${raw.payerName} (${raw.payerCode})`;
  else if (pay?.gateway === 'BILLING_WALLET') billedBy = 'Online · Billing wallet';
  return {
    o, pkg, company: c, seller, franchiseSells, buyer: { name: o.member?.fullName ?? '', code: o.member?.distributorCode ?? '', mobile: o.member?.user.mobile ?? '', email: o.member?.user.email ?? '', address: addrText(buyerAddr), gstin: ship.buyerGstin ?? '' },
    pos, interState, rows, totals, split, byRate: taxByRate(lines, interState), payment: pay, paymentText: paymentText(pay), billedBy,
    demo: !seller.gstin, deliveredAtCounter: ship.mode === 'COUNTER',
  };
}

const CSS = `body{font-family:Arial,Helvetica,sans-serif;color:#1f2937;margin:24px;font-size:12px}h1{color:#14532d;margin:0;font-size:20px}h2{margin:0;font-size:16px}
table{width:100%;border-collapse:collapse;margin-top:12px}th,td{border:1px solid #d1d5db;padding:6px;text-align:left;vertical-align:top}th{background:#ecfdf5;font-size:11px}
.r{text-align:right}.muted{color:#6b7280;font-size:10.5px}.top{display:flex;justify-content:space-between;gap:24px}.box{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:12px}
.box div{border:1px solid #d1d5db;padding:8px;border-radius:6px}.tot td{border:none;padding:3px 6px}.badge{display:inline-block;background:#fef3c7;color:#92400e;padding:2px 8px;border-radius:8px;font-size:10.5px}
.pk td{background:#f8fafc;font-weight:bold}.sign{margin-top:36px;text-align:right}@page{size:A4;margin:12mm}@media print{button{display:none}body{margin:0}}`;

async function renderDoc(orderId: string, cn?: { no: string; date: string | Date; reason?: string }) {
  const d = await invoiceData(orderId);
  const { o, pkg, seller, buyer, rows, totals, split, byRate, interState } = d;
  const neg = cn ? -1 : 1;
  const m = (v: Prisma.Decimal | number) => num2(Number(v) * neg);
  const title = cn ? 'CREDIT NOTE' : 'TAX INVOICE';
  const taxCols = interState ? '<th class="r">IGST</th>' : '<th class="r">CGST</th><th class="r">SGST</th>';
  const taxCells = (r: { cgst: Prisma.Decimal; sgst: Prisma.Decimal; igst: Prisma.Decimal; rate: Prisma.Decimal }) =>
    interState ? `<td class="r">${m(r.igst)}<div class="muted">${num2(r.rate)}%</div></td>` : `<td class="r">${m(r.cgst)}<div class="muted">${num2(r.rate.div(2))}%</div></td><td class="r">${m(r.sgst)}<div class="muted">${num2(r.rate.div(2))}%</div></td>`;
  const pkgRow = pkg ? `<tr class="pk"><td></td><td colspan="${interState ? 7 : 8}">${esc(pkg.name)} (package)</td><td class="r">${esc(o.bvTotal)}</td></tr>` : '';
  const lineRows = rows.map((r, n) => `<tr><td>${n + 1}</td><td>${esc(r.item.product.name)}<div class="muted">${esc(r.item.product.sku)}</div></td><td>${esc(r.item.product.hsnCode ?? '—')}</td><td class="r">${r.qty}</td>
<td class="r">${num2(r.gross.div(r.qty))}</td><td class="r">${m(r.taxable)}</td>${taxCells(r)}<td class="r">${m(r.gross)}</td><td class="r">${pkg ? '' : esc(r.item.unitBv.mul(r.qty))}</td></tr>`).join('');
  const rateRows = byRate.map((r) => `<tr><td>${num2(r.rate)}%</td><td class="r">${m(r.taxable)}</td>${interState ? `<td class="r">${m(r.igst)}</td>` : `<td class="r">${m(r.cgst)}</td><td class="r">${m(r.sgst)}</td>`}<td class="r">${m(r.tax)}</td></tr>`).join('');
  const c = d.company;
  const bank = !cn && !d.franchiseSells && c.accountNumber ? `<p class="muted">Bank: ${esc(c.accountName || c.legalName)} · ${esc(c.bankName)} · A/c ${esc(c.accountNumber)} · IFSC ${esc(c.ifsc)}</p>` : '';
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title} ${esc(cn?.no ?? o.invoiceNo)}</title><style>${CSS}</style></head>
<body><button onclick="window.print()" style="float:right;padding:8px 14px">Print / Save PDF</button>
<div class="top"><div><h1>${esc(seller.name)}</h1>${!d.franchiseSells && c.tagline ? `<div class="muted">${esc(c.tagline)}</div>` : ''}
<div>${esc(seller.address || 'Address: to be filled in Plan settings')}</div>
<div>GSTIN: <b>${esc(seller.gstin || 'not filled in')}</b>${seller.state ? ` · State: ${esc(seller.state.name)} (${seller.state.code})` : ''}${seller.cin ? ` · CIN ${esc(seller.cin)}` : ''}</div>
${seller.phone || seller.email ? `<div class="muted">${esc([seller.phone, seller.email].filter(Boolean).join(' · '))}</div>` : ''}</div>
<div style="text-align:right"><h2>${title}</h2>${cn ? `<div>No: <b>${esc(cn.no)}</b></div><div>Date: ${istDate(cn.date)}</div><div>Against invoice: <b>${esc(o.invoiceNo)}</b> (${istDate(o.paidAt)})</div>` : `<div>No: <b>${esc(o.invoiceNo)}</b></div><div>Date: ${istDate(o.paidAt)}</div>`}<div>Order: ${esc(o.orderNo)}</div></div></div>
<div class="box"><div><b>Bill to</b><br>${esc(buyer.name)} (${esc(buyer.code)})<br>${esc(buyer.mobile)}${buyer.address ? `<br>${esc(buyer.address)}` : ''}${buyer.gstin ? `<br>GSTIN: ${esc(buyer.gstin)}` : ''}</div>
<div><b>Place of supply:</b> ${d.pos ? `${esc(d.pos.name)} (${d.pos.code})` : 'not known'}<br><b>Supply:</b> ${interState ? 'Inter-state (IGST)' : 'Intra-state (CGST + SGST)'}<br><b>Payment:</b> ${esc(d.paymentText)}<br><b>Billed by:</b> ${esc(d.billedBy)}${o.franchise && !d.franchiseSells ? `<br><b>Sold at:</b> ${esc(o.franchise.name)} (${esc(o.franchise.code)})` : ''}${d.deliveredAtCounter ? '<br>Handed over at the counter' : ''}</div></div>
${cn?.reason ? `<p><b>Reason:</b> ${esc(cn.reason)}</p>` : ''}
<table><thead><tr><th>#</th><th>Item</th><th>HSN</th><th class="r">Qty</th><th class="r">Rate incl. GST</th><th class="r">Taxable</th>${taxCols}<th class="r">Amount</th><th class="r">BV</th></tr></thead><tbody>${pkgRow}${lineRows}</tbody></table>
<div class="top"><table style="width:55%"><thead><tr><th>GST rate</th><th class="r">Taxable</th>${interState ? '<th class="r">IGST</th>' : '<th class="r">CGST</th><th class="r">SGST</th>'}<th class="r">Total tax</th></tr></thead><tbody>${rateRows}</tbody></table>
<table class="tot" style="width:40%"><tr><td>Taxable value</td><td class="r">${m(totals.taxable)}</td></tr>${interState ? `<tr><td>IGST</td><td class="r">${m(split.igst)}</td></tr>` : `<tr><td>CGST</td><td class="r">${m(split.cgst)}</td></tr><tr><td>SGST</td><td class="r">${m(split.sgst)}</td></tr>`}
<tr><td><b>${cn ? 'Credit amount' : 'Grand total'}</b></td><td class="r"><b>${inr(Number(o.grandTotal) * neg)}</b></td></tr><tr><td>Total BV</td><td class="r">${cn ? '−' : ''}${esc(o.bvTotal)}</td></tr></table></div>
<p><b>Amount in words:</b> ${esc(amountInWords(o.grandTotal))}${cn ? ' (credited)' : ''}</p>${bank}
<p class="muted">${esc(c.invoiceFooter)} This is a computer-generated ${cn ? 'credit note' : 'invoice'}.${d.demo ? ' <span class="badge">DEMO</span> Fill in the company GSTIN, address and state in Plan settings → Company & invoice.' : ''}</p>
<div class="sign">For ${esc(seller.name)}<br><br><br>${esc(!d.franchiseSells && c.signatory ? c.signatory : 'Authorised signatory')}<div class="muted">Authorised signatory</div></div>
</body></html>`;
}

/** A4 tax invoice */
export const renderInvoice = (orderId: string) => renderDoc(orderId);

/** Credit note of an approved return (number series CN/…) */
export async function creditNoteFor(returnId: string) {
  const rec = await prisma.pendingAction.findFirst({ where: { action: CREDIT_NOTE, entityId: returnId } });
  return rec ? (rec.payload as { creditNoteNo: string; orderId: string; date: string; amount: string }) : null;
}
export async function renderCreditNote(returnId: string) {
  const cn = await creditNoteFor(returnId);
  if (!cn) throw notFound('Credit note');
  const rr = await prisma.returnRequest.findUnique({ where: { id: returnId } });
  return renderDoc(cn.orderId, { no: cn.creditNoteNo, date: cn.date, reason: rr?.reason });
}

/** 80 mm thermal receipt */
export async function renderReceipt(orderId: string) {
  const d = await invoiceData(orderId);
  const { o, seller, buyer, rows, totals, split, interState } = d;
  const items = rows.map((r) => `<tr><td colspan="3">${esc(r.item.product.name)}</td></tr><tr><td>${r.qty} × ${num2(r.gross.div(r.qty))}</td><td class="r">${num2(r.rate)}%</td><td class="r">${num2(r.gross)}</td></tr>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Receipt ${esc(o.invoiceNo)}</title><style>
body{font-family:'Courier New',monospace;font-size:11px;width:72mm;margin:0 auto;padding:4mm 0;color:#000}h1{font-size:13px;text-align:center;margin:0}.c{text-align:center}.r{text-align:right}
table{width:100%;border-collapse:collapse}td{padding:1px 0;vertical-align:top}hr{border:none;border-top:1px dashed #000;margin:4px 0}@page{size:80mm auto;margin:2mm}@media print{button{display:none}}</style></head>
<body><button onclick="window.print()" style="width:100%;padding:6px;margin-bottom:6px">Print receipt</button>
<h1>${esc(seller.name)}</h1><div class="c">${esc(seller.address)}</div>${seller.gstin ? `<div class="c">GSTIN ${esc(seller.gstin)}</div>` : ''}<hr>
<div>Invoice: ${esc(o.invoiceNo)}</div><div>Date: ${istTime(o.paidAt)}</div><div>${esc(buyer.name)} (${esc(buyer.code)})</div>${d.pkg ? `<div>Package: ${esc(d.pkg.name)}</div>` : ''}<hr>
<table>${items}</table><hr><table><tr><td>Taxable</td><td class="r">${num2(totals.taxable)}</td></tr>${interState ? `<tr><td>IGST</td><td class="r">${num2(split.igst)}</td></tr>` : `<tr><td>CGST</td><td class="r">${num2(split.cgst)}</td></tr><tr><td>SGST</td><td class="r">${num2(split.sgst)}</td></tr>`}
<tr><td><b>TOTAL</b></td><td class="r"><b>${inr(o.grandTotal)}</b></td></tr><tr><td>BV</td><td class="r">${esc(o.bvTotal)}</td></tr></table><hr>
<div>Paid: ${esc(d.paymentText)}</div><div>Billed by: ${esc(d.billedBy)}</div><hr><div class="c">Thank you! ${esc(d.company.tagline)}</div>${d.demo ? '<div class="c">(DEMO – company GSTIN not filled in)</div>' : ''}
</body></html>`;
}
