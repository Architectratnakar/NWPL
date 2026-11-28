/**
 * Office billing counter (Super Admin + Finance): bill a distributor at the company office.
 * Creates the order and pays it in one step through markOrderPaid (company stock, strict stock check).
 */
import { randomUUID } from 'crypto';
import type { Request } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { badRequest, notFound } from '../lib/http';
import { audit } from '../lib/audit';
import { findState, GSTIN_RE, splitTax, taxByRate, taxLines, taxTotals } from '../lib/gst';
import { getSettings } from '../lib/settings';
import { BILLING_GATEWAY, createOrder, currentPrices, customPackageLines, markOrderPaid, packagePrice } from './orders';
import { debitBilling } from './wallet';

export const OFFICE_MODES = ['CASH', 'UPI', 'CARD', 'BANK', 'CHEQUE', 'BILLING_WALLET'] as const;
export type OfficeMode = (typeof OFFICE_MODES)[number];
export const gatewayOf = (mode: OfficeMode) => (mode === 'BILLING_WALLET' ? BILLING_GATEWAY : `OFFICE_${mode}`);

export interface OfficePayment { mode: OfficeMode; reference?: string; paidOn?: string; bank?: string; note?: string }

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
const today = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

/** Checks the payment details for a mode and returns them cleaned (reference upper-case, no spaces). */
export async function checkOfficePayment(p: OfficePayment) {
  const ref = (p.reference ?? '').replace(/\s+/g, '').toUpperCase();
  const out: Record<string, string> = { mode: p.mode };
  const needDate = () => {
    if (!p.paidOn || !/^\d{4}-\d{2}-\d{2}$/.test(p.paidOn)) throw badRequest('Enter the date the money was paid');
    if (p.paidOn > today()) throw badRequest('The payment date cannot be in the future');
    out.paidOn = p.paidOn;
  };
  switch (p.mode) {
    case 'CASH':
    case 'BILLING_WALLET':
      break;
    case 'UPI':
      if (!/^[A-Z0-9]{6,30}$/.test(ref)) throw badRequest('Enter the UPI reference / UTR (6–30 letters or digits)');
      break;
    case 'CARD':
      if (/^\d{12,19}$/.test(ref)) throw badRequest('Do not enter the full card number — enter only the last 4 digits or the approval code');
      if (!/^[A-Z0-9]{4,20}$/.test(ref)) throw badRequest('Enter the last 4 digits of the card or the approval code (4–20 letters or digits)');
      break;
    case 'BANK':
      if (!/^[A-Z0-9]{6,30}$/.test(ref)) throw badRequest('Enter the bank UTR (6–30 letters or digits)');
      needDate();
      break;
    case 'CHEQUE':
      if (!/^\d{6,10}$/.test(ref)) throw badRequest('Enter the cheque number (6–10 digits)');
      if (!p.bank || p.bank.trim().length < 2) throw badRequest('Enter the bank of the cheque');
      out.bank = p.bank.trim().slice(0, 60);
      needDate();
      break;
    default:
      throw badRequest('Choose a payment mode');
  }
  if (ref && !['CASH', 'BILLING_WALLET'].includes(p.mode)) {
    out.reference = ref;
    // the same reference can not pay two orders
    const used = await prisma.payment.findFirst({ where: { gateway: gatewayOf(p.mode), status: { in: ['SUCCESS', 'REFUNDED'] }, raw: { path: ['reference'], equals: ref } }, include: { order: { select: { orderNo: true } } } });
    if (used) throw badRequest(`Reference ${ref} was already used for order ${used.order.orderNo}`);
  }
  if (p.note?.trim()) out.note = p.note.trim().slice(0, 200);
  return out;
}

export type BillType = 'JOINING' | 'UPGRADE' | 'REPURCHASE' | 'RETAIL';

/** What can be billed to this distributor */
export function allowedTypes(m: { packageTier: string; status: string }) {
  const blocked = m.status === 'BLOCKED' || m.status === 'TERMINATED';
  const why = (t: BillType): string | null => {
    if (blocked) return `The ID is ${m.status.toLowerCase()}`;
    if (t === 'JOINING' && m.packageTier !== 'NONE') return 'Already activated';
    if (t === 'UPGRADE' && m.packageTier !== 'BASIC') return m.packageTier === 'NONE' ? 'Not activated yet' : 'Already 100 BV';
    if (t === 'REPURCHASE' && m.packageTier === 'NONE') return 'Activate the ID first (joining)';
    return null;
  };
  return (['JOINING', 'UPGRADE', 'REPURCHASE', 'RETAIL'] as BillType[]).map((t) => ({ type: t, allowed: !why(t), reason: why(t) }));
}

export async function memberForBilling(code: string) {
  const m = await prisma.member.findUnique({
    where: { distributorCode: code.trim().toUpperCase() },
    include: { user: { select: { mobile: true, email: true } }, wallet: { select: { billingBalance: true } } },
  });
  if (!m) throw notFound(`Distributor ${code.trim().toUpperCase()}`);
  const addr = (m.address ?? {}) as Record<string, string>;
  return {
    id: m.id, code: m.distributorCode, name: m.fullName, mobile: m.user.mobile, email: m.user.email, status: m.status, packageTier: m.packageTier,
    kycStatus: m.kycStatus, billingBalance: m.wallet?.billingBalance ?? D(0), address: addr, state: findState(addr.state)?.name ?? addr.state ?? null,
    types: allowedTypes(m), blocked: m.status === 'BLOCKED' || m.status === 'TERMINATED',
  };
}

export interface BillInput {
  distributorCode: string;
  type: BillType;
  items?: { productId: number; qty: number }[];
  packageCode?: string;
  /** state of the courier address (for the place of supply in the quote) */
  deliveryState?: string;
}

/** Server-side totals for the counter screen — the same calculation as createOrder + the invoice */
export async function quoteBill(input: BillInput) {
  const m = await memberForBilling(input.distributorCode);
  const { values: s } = await getSettings();
  const sellerState = findState(s.company.state);
  const pos = findState(input.deliveryState) ?? findState(m.address.state) ?? sellerState;
  const interState = !!(pos && sellerState && pos.code !== sellerState.code);
  let lines: { productId: number; name: string; qty: number; unitPrice: Prisma.Decimal; gstRate: Prisma.Decimal; bv: Prisma.Decimal; stock: number }[] = [];
  let grand = D(0);
  let bv = D(0);
  const warnings: string[] = [];
  let minimum: Prisma.Decimal | null = null;
  let custom = false;
  if (input.type === 'JOINING' || input.type === 'UPGRADE') {
    const pkg = await prisma.package.findUnique({ where: { code: input.packageCode ?? '' }, include: { items: { include: { product: true } } } });
    if (!pkg) return { member: m, lines: [], totals: null, warnings: ['Choose a package'] };
    const pp = await packagePrice(pkg);
    grand = pp.price;
    bv = D(pkg.bv);
    minimum = pp.price;
    if (input.items?.length) {
      // the member's own product choice for the package: worth at least the package price, BV stays the package BV
      if (s.orders?.customPackageProducts === false) warnings.push('Changing the products of a package is switched off — take the package as it is');
      const c = await customPackageLines(pkg, input.items);
      if (c.short.gt(0)) warnings.push(`Choose products worth at least ₹${c.minimum.toFixed(2)} for ${pkg.name} — ₹${c.short.toFixed(2)} more needed`);
      grand = c.total;
      lines = c.lines.map((l) => ({ productId: l.productId, name: l.name, qty: l.qty, unitPrice: l.unitPrice, gstRate: l.gstRate, bv: D(0), stock: l.stock }));
      custom = true;
    } else {
    const dp = await currentPrices(pkg.items.map((i) => i.productId));
    const w = pkg.items.map((i) => D(dp.get(i.productId)?.dp ?? 0).mul(i.qty));
    const tw = w.reduce((a, x) => a.add(x), D(0));
    lines = pkg.items.map((i, k) => ({
      productId: i.productId, name: i.product.name, qty: i.qty, gstRate: i.product.gstRate, bv: D(0), stock: i.product.stock,
      unitPrice: (tw.gt(0) ? grand.mul(w[k]).div(tw) : grand.mul(i.qty).div(pkg.items.reduce((a, x) => a + x.qty, 0) || 1)).div(i.qty).toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN),
    }));
    }
  } else {
    const ids = (input.items ?? []).map((i) => i.productId);
    const products = await prisma.product.findMany({ where: { id: { in: ids } } });
    const prices = await currentPrices(ids);
    for (const it of input.items ?? []) {
      const p = products.find((x) => x.id === it.productId);
      const pr = prices.get(it.productId);
      if (!p || !pr || !p.isActive) { warnings.push(`Product ${it.productId} is not available`); continue; }
      const unit = input.type === 'RETAIL' ? pr.mrp : pr.dp;
      const lineBv = input.type === 'RETAIL' ? D(0) : pr.bv;
      lines.push({ productId: p.id, name: p.name, qty: it.qty, unitPrice: unit, gstRate: p.gstRate, bv: lineBv.mul(it.qty), stock: p.stock });
      grand = grand.add(unit.mul(it.qty));
      bv = bv.add(lineBv.mul(it.qty));
    }
  }
  const need = new Map<number, number>();
  for (const l of lines) need.set(l.productId, (need.get(l.productId) ?? 0) + l.qty);
  if (s.orders?.checkCompanyStock) for (const l of lines) if ((need.get(l.productId) ?? 0) > l.stock) warnings.push(`Not enough stock of ${l.name} (${l.stock} left, need ${need.get(l.productId)})`);
  const tl = taxLines(lines, grand);
  const t = taxTotals(tl);
  return {
    member: m, interState, placeOfSupply: pos,
    lines: lines.map((l, k) => ({ ...l, gross: tl[k].gross, taxable: tl[k].taxable, tax: tl[k].tax, ...splitTax(tl[k].tax, interState) })),
    totals: lines.length ? { taxable: t.taxable, tax: t.tax, ...splitTax(t.tax, interState), grandTotal: grand, bv, byRate: taxByRate(tl, interState) } : null,
    warnings: [...new Set(warnings)],
    /** package orders: the least the products must be worth, and whether the member changed the products */
    packageMinimum: minimum, customProducts: custom,
  };
}

export interface CreateBillInput extends BillInput {
  billKey: string;
  payment: OfficePayment;
  delivery: { mode: 'COUNTER' | 'COURIER'; address?: { name?: string; phone?: string; line1?: string; city?: string; state?: string; pincode?: string } };
  buyerGstin?: string;
}

const billRef = (key: string) => `OFFICE-${key}`;

async function existingBill(key: string) {
  const p = await prisma.payment.findUnique({ where: { gatewayRef: billRef(key) }, select: { orderId: true } });
  return p ? prisma.order.findUnique({ where: { id: p.orderId }, include: { items: { include: { product: { select: { name: true } } } }, payments: true } }) : null;
}

/** Create + pay an office bill. The same billKey twice returns the first bill (double-click safe). */
export async function createOfficeBill(input: CreateBillInput, staff: { id: string; name: string }, req: Request) {
  const again = await existingBill(input.billKey);
  if (again) return { order: again, duplicate: true };
  const m = await memberForBilling(input.distributorCode);
  if (m.blocked) throw badRequest(`${m.code} is ${m.status.toLowerCase()} — it cannot be billed`);
  const t = m.types.find((x) => x.type === input.type);
  if (!t?.allowed) throw badRequest(`${input.type.toLowerCase()} can not be billed to ${m.code}: ${t?.reason}`);
  if ((input.type === 'REPURCHASE' || input.type === 'RETAIL') && !input.items?.length) throw badRequest('Add at least one product');
  if ((input.type === 'JOINING' || input.type === 'UPGRADE') && !input.packageCode) throw badRequest('Choose a package');
  const buyerGstin = input.buyerGstin?.trim().toUpperCase();
  if (buyerGstin && !GSTIN_RE.test(buyerGstin)) throw badRequest('The buyer GSTIN is not valid (15 characters, e.g. 09ABCDE1234F1Z5)');
  const pay = await checkOfficePayment(input.payment);

  // shipping: handed over at the counter, or courier to an address
  let shipping: Record<string, unknown> = { mode: 'COUNTER' };
  if (input.delivery.mode === 'COURIER') {
    const a = input.delivery.address ?? {};
    if (!a.line1?.trim() || !a.city?.trim() || !a.state?.trim() || !/^\d{6}$/.test(a.pincode ?? '')) throw badRequest('Enter the courier address: address line, city, state and a 6-digit PIN code');
    shipping = { mode: 'COURIER', name: a.name?.trim() || m.name, phone: a.phone?.trim() || m.mobile, line1: a.line1.trim(), city: a.city.trim(), state: findState(a.state)?.name ?? a.state.trim(), pincode: a.pincode };
  }
  if (buyerGstin) shipping.buyerGstin = buyerGstin;

  // friendly checks before anything is created (the real checks are atomic inside markOrderPaid)
  const q = await quoteBill(input);
  if (q.warnings.length) throw badRequest(q.warnings.join('; '));
  if (!q.totals) throw badRequest('Nothing to bill');
  if (pay.mode === 'BILLING_WALLET' && D(m.billingBalance).lt(q.totals.grandTotal)) throw badRequest(`Not enough in the Billing wallet (₹${m.billingBalance} available, bill ₹${q.totals.grandTotal})`);

  const started = new Date();
  const order = await createOrder({ memberId: m.id, type: input.type, items: input.items, packageCode: input.packageCode, shipping });
  const isNew = order.createdAt >= new Date(started.getTime() - 1000);
  if (!isNew) await prisma.order.update({ where: { id: order.id }, data: { shipping: shipping as Prisma.InputJsonValue } }); // the member's own unpaid joining order is re-used
  const raw = { source: 'OFFICE', kind: 'COUNTER_BILL', ...pay, billKey: input.billKey, billedBy: staff.id, billedByName: staff.name, delivery: input.delivery.mode };
  try {
    const paid = await markOrderPaid(order.id, gatewayOf(pay.mode as OfficeMode), billRef(input.billKey), staff.id, {
      raw,
      strictStock: !!(await getSettings()).values.orders?.checkCompanyStock,
      inTx: pay.mode === 'BILLING_WALLET' ? (tx, o) => debitBilling(tx, o.memberId, o.grandTotal, 'ORDER_PAY', o.id, `Office bill ${o.orderNo} paid from the Billing wallet`) : undefined,
    });
    if (!paid?.payments.some((p) => p.gatewayRef === billRef(input.billKey) && p.status === 'SUCCESS')) {
      const first = await existingBill(input.billKey);
      if (first) return { order: first, duplicate: true };
      throw badRequest(`Order ${order.orderNo} was just paid or changed — refresh the page`);
    }
    if (input.delivery.mode === 'COUNTER') await prisma.order.update({ where: { id: order.id }, data: { status: 'DELIVERED' } });
    await audit(req, 'BILLING.OFFICE_BILL', 'Order', order.id, undefined, { member: m.code, type: input.type, total: order.grandTotal, mode: pay.mode, reference: pay.reference ?? null, delivery: input.delivery.mode, billedBy: staff.name });
    if (pay.mode === 'BILLING_WALLET') await audit(req, 'WALLET.BILLING_SPEND', 'Member', m.id, undefined, { orderId: order.id, orderNo: order.orderNo, amount: order.grandTotal, by: 'OFFICE' });
    return { order: (await existingBill(input.billKey))!, duplicate: false };
  } catch (e) {
    // a double click that lost the race: return the first bill
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      if (isNew) await prisma.order.updateMany({ where: { id: order.id, status: 'PENDING_PAYMENT' }, data: { status: 'CANCELLED' } });
      const first = await existingBill(input.billKey);
      if (first) return { order: first, duplicate: true };
    }
    if (isNew) await prisma.order.updateMany({ where: { id: order.id, status: 'PENDING_PAYMENT' }, data: { status: 'CANCELLED' } });
    throw e;
  }
}

/** Admin → Orders → "Mark paid": payment received at the office for an order the distributor placed */
export async function markPaidAtOffice(orderId: string, p: OfficePayment, staff: { id: string; name: string }, req: Request) {
  if (p.mode === 'BILLING_WALLET') throw badRequest('The distributor pays from the Billing wallet himself, or use the Billing counter');
  const o = await prisma.order.findUnique({ where: { id: orderId }, include: { member: { select: { distributorCode: true } } } });
  if (!o) throw notFound('Order');
  if (o.status !== 'PENDING_PAYMENT') throw badRequest('Only unpaid orders can be marked paid');
  const pay = await checkOfficePayment(p);
  const ref = `OFFICE-MP-${randomUUID()}`;
  const paid = await markOrderPaid(o.id, gatewayOf(p.mode), ref, staff.id, { raw: { source: 'OFFICE', kind: 'MARK_PAID', ...pay, billedBy: staff.id, billedByName: staff.name } });
  if (!paid?.payments.some((x) => x.gatewayRef === ref)) throw badRequest(`Order ${o.orderNo} was just paid or changed — refresh the page`);
  await audit(req, 'ORDER.MARK_PAID', 'Order', o.id, { status: o.status }, { member: o.member?.distributorCode, total: o.grandTotal, mode: pay.mode, reference: pay.reference ?? null, by: staff.name });
  return paid;
}
