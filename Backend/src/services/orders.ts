import { Prisma, type OrderType } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { badRequest, notFound } from '../lib/http';
import { istParts, nextCounter, nextInvoiceNo, nextOrderNo } from '../lib/counters';
import { propagatePosting } from '../engine/bv';
import { getSettings } from '../lib/settings';
import { enterAutopool } from '../engine/autopool';
import { createFranchiseCommission, franchiseReturnStockIn, franchiseSaleStockOut } from './franchise';
import { creditBilling, debitBilling } from './wallet';
import { taxLines, taxTotals } from '../lib/gst';

/** Payment gateway name for orders paid from the member's Billing wallet */
export const BILLING_GATEWAY = 'BILLING_WALLET';

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);

/** Current price row of every product */
export async function currentPrices(productIds?: number[]) {
  const now = new Date();
  const prices = await prisma.productPrice.findMany({
    where: { productId: productIds ? { in: productIds } : undefined, effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] },
    orderBy: { effectiveFrom: 'desc' },
  });
  const map = new Map<number, (typeof prices)[number]>();
  for (const p of prices) if (!map.has(p.productId)) map.set(p.productId, p);
  return map;
}

/**
 * Price of a joining / upgrade package.
 * A package may be saved WITHOUT a price: then the buyer pays the current DP of its products.
 */
export async function packagePrice(pkg: { price: Prisma.Decimal | null; items: { productId: number; qty: number }[] }) {
  const dp = await currentPrices(pkg.items.map((i) => i.productId));
  const productsTotal = pkg.items.reduce((a, i) => a.add(D(dp.get(i.productId)?.dp ?? 0).mul(i.qty)), D(0));
  const fixed = pkg.price !== null;
  return { price: fixed ? D(pkg.price!) : productsTotal, fixedPrice: fixed, productsTotal };
}


/**
 * Package with the member's OWN product choice (joining / upgrade): the chosen products at DP must be worth at least the
 * package price. The member pays the chosen products' DP total; the BV stays the package BV (that is what activates the ID).
 */
export async function customPackageLines(pkg: { price: Prisma.Decimal | null; items: { productId: number; qty: number }[]; bv: Prisma.Decimal }, items: { productId: number; qty: number }[]) {
  const merged = new Map<number, number>();
  for (const it of items) if (it.qty > 0) merged.set(it.productId, (merged.get(it.productId) ?? 0) + it.qty);
  if (!merged.size) throw badRequest('Choose at least one product for the package');
  const ids = [...merged.keys()];
  const products = await prisma.product.findMany({ where: { id: { in: ids }, isActive: true } });
  const prices = await currentPrices(ids);
  const lines: { productId: number; qty: number; unitPrice: Prisma.Decimal; unitBv: Prisma.Decimal; gstRate: Prisma.Decimal; name: string; stock: number }[] = [];
  let total = D(0);
  for (const [id, qty] of merged) {
    const p = products.find((x) => x.id === id);
    const pr = prices.get(id);
    if (!p || !pr) throw badRequest(`Product ${id} is not available`);
    lines.push({ productId: id, qty, unitPrice: pr.dp, unitBv: D(0), gstRate: p.gstRate, name: p.name, stock: p.stock });
    total = total.add(pr.dp.mul(qty));
  }
  const minimum = (await packagePrice(pkg)).price;
  return { lines, total, minimum, short: Prisma.Decimal.max(minimum.sub(total), D(0)) };
}

export interface CreateOrderInput {
  memberId: string;
  type: OrderType;
  packageCode?: string;
  items?: { productId: number; qty: number }[];
  shipping?: Record<string, unknown>;
  /** set when the order is sold at a franchise counter (stock comes from the franchise) */
  franchiseId?: string | null;
}

export async function createOrder(input: CreateOrderInput) {
  const member = await prisma.member.findUnique({ where: { id: input.memberId } });
  if (!member) throw notFound('Member');
  if (member.status === 'BLOCKED' || member.status === 'TERMINATED') throw badRequest('Your ID is not active');

  let packageId: number | null = null;
  let lines: { productId: number; qty: number; unitPrice: Prisma.Decimal; unitBv: Prisma.Decimal; gstRate: Prisma.Decimal }[] = [];
  let grand = D(0);
  let bv = D(0);

  if (input.type === 'JOINING' || input.type === 'UPGRADE') {
    const pkg = await prisma.package.findUnique({ where: { code: input.packageCode ?? '' }, include: { items: { include: { product: true } } } });
    if (!pkg || !pkg.isActive) throw badRequest('Package not found');
    if (input.type === 'JOINING') {
      if (pkg.isUpgrade) throw badRequest('Choose a joining package, not an upgrade');
      if (member.packageTier !== 'NONE') throw badRequest('Your ID is already activated');
    } else {
      if (!pkg.isUpgrade) throw badRequest('Choose the upgrade package');
      if (member.packageTier !== 'BASIC') throw badRequest('Only 40 BV IDs can upgrade');
    }
    const custom = !!input.items?.length;
    const pending = await prisma.order.findFirst({ where: { memberId: member.id, type: input.type, status: 'PENDING_PAYMENT' } });
    if (pending) {
      // reuse the unpaid order for the SAME package (standard products); a different package or own products replace it
      if (!custom && pending.packageId === pkg.id && (pending.franchiseId ?? null) === (input.franchiseId ?? null)) return pending;
      await prisma.order.update({ where: { id: pending.id }, data: { status: 'CANCELLED' } });
    }
    packageId = pkg.id;
    const pp = await packagePrice(pkg);
    if (pp.price.lte(0)) throw badRequest('This package has no price yet. Please contact the company.');
    grand = pp.price;
    bv = D(pkg.bv);
    if (custom) {
      const { values: st } = await getSettings();
      if (st.orders?.customPackageProducts === false) throw badRequest('Changing the products of a package is switched off — take the package as it is');
      const c = await customPackageLines(pkg, input.items!);
      if (c.short.gt(0)) throw badRequest(`Choose products worth at least ₹${c.minimum.toFixed(2)} for ${pkg.name} — ₹${c.short.toFixed(2)} more needed`);
      grand = c.total;
      lines = c.lines.map(({ name: _n, stock: _s, ...l }) => l);
    } else {
    // The package price is shared over its products in proportion to their current DP (by quantity when there is no DP),
    // so every product carries its own value and its own GST rate on the invoice. BV stays on the package.
    const dp = await currentPrices(pkg.items.map((i) => i.productId));
    const weights = pkg.items.map((i) => D(dp.get(i.productId)?.dp ?? 0).mul(i.qty));
    const tw = weights.reduce((a, w) => a.add(w), D(0));
    lines = pkg.items.map((i, k) => {
      const share = tw.gt(0) ? grand.mul(weights[k]).div(tw) : grand.mul(i.qty).div(pkg.items.reduce((a, x) => a + x.qty, 0) || 1);
      return { productId: i.productId, qty: i.qty, unitPrice: share.div(i.qty).toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN), unitBv: D(0), gstRate: i.product.gstRate };
    });
    }
  } else {
    if (!input.items?.length) throw badRequest('Add at least one product');
    if (input.type === 'REPURCHASE' && member.packageTier === 'NONE') throw badRequest('Activate your ID first');
    const products = await prisma.product.findMany({ where: { id: { in: input.items.map((i) => i.productId) }, isActive: true } });
    const prices = await currentPrices(products.map((p) => p.id));
    for (const it of input.items) {
      const p = products.find((x) => x.id === it.productId);
      const pr = prices.get(it.productId);
      if (!p || !pr) throw badRequest(`Product ${it.productId} is not available`);
      const unit = input.type === 'RETAIL' ? pr.mrp : pr.dp;
      lines.push({ productId: p.id, qty: it.qty, unitPrice: unit, unitBv: input.type === 'RETAIL' ? D(0) : pr.bv, gstRate: p.gstRate });
      grand = grand.add(unit.mul(it.qty));
      bv = bv.add((input.type === 'RETAIL' ? D(0) : pr.bv).mul(it.qty));
    }
  }

  // GST per line with each product's own rate (prices are GST-inclusive); paise from rounding go to the last line
  const t = lines.length ? taxTotals(taxLines(lines, grand)) : { taxable: grand.div(1.18).toDecimalPlaces(2), tax: grand.sub(grand.div(1.18).toDecimalPlaces(2)) };
  const gst = t.tax;
  return prisma.$transaction(async (tx) =>
    tx.order.create({
      data: {
        orderNo: await nextOrderNo(tx),
        memberId: member.id,
        type: input.type,
        packageId,
        subTotal: grand.sub(gst),
        gstTotal: gst,
        grandTotal: grand,
        bvTotal: bv,
        shipping: (input.shipping as Prisma.InputJsonValue) ?? undefined,
        franchiseId: input.franchiseId ?? null,
        items: { create: lines },
      },
      include: { items: true },
    }),
  );
}

/**
 * Called when the payment gateway confirms payment (here: the DEMO gateway).
 * Idempotent: paying an already-paid order does nothing.
 */
export async function markOrderPaid(
  orderId: string,
  gateway = 'DEMO',
  gatewayRef?: string,
  actorId = 'system',
  /** runs INSIDE the payment transaction after the order is claimed (e.g. debit the Billing wallet); if it throws, nothing is paid */
  opts?: {
    inTx?: (tx: Prisma.TransactionClient, order: { id: string; orderNo: string; memberId: string; grandTotal: Prisma.Decimal }) => Promise<unknown>;
    /** details saved on the Payment (office bill: mode, reference, billed by …). Never card / UPI numbers. */
    raw?: Record<string, unknown>;
    /** refuse the payment when company stock is not enough (office counter) */
    strictStock?: boolean;
    /** an existing CREATED / FAILED Payment row (online gateway) becomes SUCCESS instead of a new row */
    paymentId?: string;
  },
) {
  const { values: s } = await getSettings();
  const posting = await prisma.$transaction(async (tx) => {
    const order = await tx.order.findUnique({ where: { id: orderId } });
    if (!order) throw notFound('Order');
    if (order.status !== 'PENDING_PAYMENT') return null;

    // claim the order atomically: a cancel at the same moment can never be overwritten by a payment
    const claimed = await tx.order.updateMany({ where: { id: orderId, status: 'PENDING_PAYMENT' }, data: { status: 'INVOICED', paidAt: new Date() } });
    if (claimed.count !== 1) return null;
    await tx.order.update({ where: { id: orderId }, data: { invoiceNo: await nextInvoiceNo(tx) } });
    if (opts?.inTx) await opts.inTx(tx, { id: order.id, orderNo: order.orderNo, memberId: order.memberId!, grandTotal: order.grandTotal });
    if (opts?.paymentId) {
      const prev = await tx.payment.findUnique({ where: { id: opts.paymentId } });
      const done = await tx.payment.updateMany({
        where: { id: opts.paymentId, orderId, status: { in: ['CREATED', 'FAILED'] } },
        data: { status: 'SUCCESS', raw: { ...((prev?.raw as object) ?? {}), ...(opts.raw ?? {}) } as Prisma.InputJsonValue },
      });
      if (done.count !== 1) throw badRequest('This payment was already used');
    } else {
      await tx.payment.create({ data: { orderId, gateway, gatewayRef: gatewayRef ?? `${gateway}-${orderId}`, amount: order.grandTotal, status: 'SUCCESS', raw: opts?.raw ? (opts.raw as Prisma.InputJsonValue) : undefined } });
    }

    const member = await tx.member.findUniqueOrThrow({ where: { id: order.memberId! } });
    let tier = member.packageTier;
    let pairUnits = 0;
    if (order.type === 'JOINING' || order.type === 'UPGRADE') {
      const pkg = await tx.package.findUniqueOrThrow({ where: { id: order.packageId! } });
      tier = pkg.tier;
      if (order.type === 'JOINING') pairUnits = 1;
      await tx.member.update({
        where: { id: member.id },
        data: order.type === 'JOINING'
          ? { status: 'ACTIVE', packageTier: pkg.tier, activatedAt: new Date() }
          : { packageTier: pkg.tier, upgradedAt: new Date() },
      });
      // non-working autopool: a newly activated ID takes the next free position
      if (order.type === 'JOINING' && s.features.autopool && s.autopool.autoEnterOnActivation) await enterAutopool(tx, member.id, 'ACTIVATION');
    }
    // stock out — from the franchise counter's stock, or from company stock
    const items = await tx.orderItem.findMany({ where: { orderId } });
    if (order.franchiseId) {
      await franchiseSaleStockOut(tx, { id: order.id, franchiseId: order.franchiseId, orderNo: order.orderNo }, items, actorId);
      await createFranchiseCommission(tx, { id: order.id, franchiseId: order.franchiseId, subTotal: order.subTotal });
    } else {
      for (const it of items) {
        if (opts?.strictStock) {
          const ok = await tx.product.updateMany({ where: { id: it.productId, stock: { gte: it.qty } }, data: { stock: { decrement: it.qty } } });
          if (ok.count !== 1) {
            const p = await tx.product.findUnique({ where: { id: it.productId }, select: { name: true, stock: true } });
            throw badRequest(`Not enough stock of ${p?.name ?? 'a product'} (${p?.stock ?? 0} left, need ${it.qty})`);
          }
        } else await tx.product.update({ where: { id: it.productId }, data: { stock: { decrement: it.qty } } });
      }
    }

    if (order.bvTotal.gt(0) || pairUnits) {
      return tx.bvPosting.create({ data: { memberId: member.id, orderId, bv: order.bvTotal, pairUnits, tier: order.type === 'UPGRADE' ? 'NONE' : tier } });
    }
    return null;
  });
  // In production a background worker does this; the demo does it immediately.
  if (posting) await prisma.$transaction((tx) => propagatePosting(tx, posting.id));
  return prisma.order.findUnique({ where: { id: orderId }, include: { items: { include: { product: true } }, payments: true } });
}

/** Approve a return: refund, reverse BV (and the joining unit), deactivate if it was the joining order. */
/** PendingAction record that holds the credit note of an approved return (no schema change) */
export const CREDIT_NOTE = 'CREDIT_NOTE';
/** maker-checker request to refund an online (gateway) payment */
export const PAYMENT_REFUND = 'PAYMENT_REFUND';
/** Online gateways whose payment can be refunded back to the card / UPI */
export const ONLINE_GATEWAYS = ['RAZORPAY'];

/** Credit note number per financial year: CN/2026-27/000001 */
async function nextCreditNoteNo(tx: Prisma.TransactionClient) {
  const { y, m } = istParts();
  const fy = m >= 4 ? y : y - 1;
  const label = `${fy}-${String((fy + 1) % 100).padStart(2, '0')}`;
  return `CN/${label}/${String(await nextCounter(tx, `credit_note_${label}`, 1)).padStart(6, '0')}`;
}

/**
 * Approve a return.
 *  refundTo ORIGINAL (default): an online payment is refunded to the card / UPI through the gateway — a refund request is
 *  raised and a SECOND staff member approves it (Finance → Online payments). BILLING: the money goes to the Billing wallet.
 *  Billing-wallet payments always go back to the Billing wallet. A credit note is issued.
 */
export async function approveReturn(returnId: string, actorId = 'system', refundTo: 'ORIGINAL' | 'BILLING' = 'ORIGINAL') {
  const posting = await prisma.$transaction(async (tx) => {
    const rr = await tx.returnRequest.findUnique({ where: { id: returnId }, include: { order: true } });
    if (!rr) throw notFound('Return request');
    if (rr.status !== 'REQUESTED') throw badRequest('Return is already processed');
    const order = rr.order;
    await tx.returnRequest.update({ where: { id: returnId }, data: { status: 'REFUNDED' } });
    await tx.order.update({ where: { id: order.id }, data: { status: 'RETURNED' } });
    // paid from the Billing wallet → the refund goes back to the Billing wallet (never to the income wallet, never to a bank)
    const billingPaid = await tx.payment.findMany({ where: { orderId: order.id, status: 'SUCCESS', gateway: BILLING_GATEWAY } });
    for (const p of billingPaid) {
      // an order bought FOR this member by another member goes back to the member who paid
      const payer = (p.raw as Record<string, string> | null)?.payerMemberId;
      await creditBilling(tx, payer ?? order.memberId!, p.amount, 'ORDER_REFUND', returnId, payer ? `Refund for returned order ${order.orderNo} (you bought it for another member)` : `Refund for returned order ${order.orderNo}`);
    }
    const online = await tx.payment.findMany({ where: { orderId: order.id, status: 'SUCCESS', gateway: { in: ONLINE_GATEWAYS } } });
    for (const p of online) {
      const raw = (p.raw as Record<string, unknown>) ?? {};
      if (refundTo === 'BILLING') {
        await creditBilling(tx, order.memberId!, p.amount, 'ORDER_REFUND', returnId, `Refund for returned order ${order.orderNo}`);
        await tx.payment.update({ where: { id: p.id }, data: { status: 'REFUNDED', raw: { ...raw, refundedTo: 'BILLING_WALLET', refundedAt: new Date().toISOString(), refundedBy: actorId } } });
      } else {
        // stays SUCCESS until the gateway refund is approved by a second person and done
        await tx.payment.update({ where: { id: p.id }, data: { raw: { ...raw, needsRefund: true, refundReason: `Return of order ${order.orderNo}` } } });
        await tx.pendingAction.create({ data: { action: PAYMENT_REFUND, entity: 'Payment', entityId: p.id, requestedBy: actorId, payload: { amount: p.amount.toString(), orderId: order.id, orderNo: order.orderNo, reason: `Return of order ${order.orderNo}`, source: 'RETURN', returnId } } });
      }
    }
    await tx.payment.updateMany({ where: { orderId: order.id, status: 'SUCCESS', gateway: { notIn: ONLINE_GATEWAYS } }, data: { status: 'REFUNDED' } });
    const cn = await nextCreditNoteNo(tx);
    await tx.pendingAction.create({ data: { action: CREDIT_NOTE, entity: 'ReturnRequest', entityId: returnId, requestedBy: actorId, decidedBy: actorId, status: 'APPROVED', decidedAt: new Date(), payload: { creditNoteNo: cn, orderId: order.id, orderNo: order.orderNo, invoiceNo: order.invoiceNo, amount: order.grandTotal.toString(), date: new Date().toISOString(), refundTo } } });
    const items = await tx.orderItem.findMany({ where: { orderId: order.id } });
    if (order.franchiseId) await franchiseReturnStockIn(tx, { id: order.id, franchiseId: order.franchiseId, orderNo: order.orderNo }, items, actorId);
    else for (const it of items) await tx.product.update({ where: { id: it.productId }, data: { stock: { increment: it.qty } } });

    const original = await tx.bvPosting.findFirst({ where: { orderId: order.id, reversalOf: null } });
    if (order.type === 'JOINING') {
      await tx.member.update({ where: { id: order.memberId! }, data: { status: 'REGISTERED', packageTier: 'NONE' } });
    }
    if (original) {
      return tx.bvPosting.create({
        data: { memberId: original.memberId, orderId: order.id, bv: original.bv.neg(), pairUnits: -original.pairUnits, tier: original.tier, reversalOf: original.id },
      });
    }
    return null;
  });
  if (posting) await prisma.$transaction((tx) => propagatePosting(tx, posting.id));
  return { ok: true };
}

export async function requestReturn(orderId: string, memberId: string, reason: string) {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order || order.memberId !== memberId) throw notFound('Order');
  if (!order.paidAt || order.status === 'RETURNED' || order.status === 'CANCELLED') throw badRequest('This order cannot be returned');
  const { values: s } = await getSettings();
  const days = (Date.now() - order.paidAt.getTime()) / 86_400_000;
  if (days > s.coolingOffDays) throw badRequest(`Returns are allowed within ${s.coolingOffDays} days`);
  const open = await prisma.returnRequest.findFirst({ where: { orderId, status: 'REQUESTED' } });
  if (open) throw badRequest('A return request is already open for this order');
  return prisma.returnRequest.create({ data: { orderId, reason } });
}

/** Pay the member's own unpaid order from their BILLING wallet — debit + invoice + BV in ONE transaction. */
export async function payFromBilling(orderId: string, memberId: string) {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order || order.memberId !== memberId) throw notFound('Order');
  if (order.status === 'CANCELLED') throw badRequest(`Order ${order.orderNo} is cancelled and cannot be paid. Place a new order.`);
  if (order.status !== 'PENDING_PAYMENT') throw badRequest(`Order ${order.orderNo} is already paid`);
  const paid = await markOrderPaid(order.id, BILLING_GATEWAY, `BILLING-${order.id}`, memberId, {
    inTx: (tx, o) => debitBilling(tx, o.memberId, o.grandTotal, 'ORDER_PAY', o.id, `Paid order ${o.orderNo} from the Billing wallet`),
  });
  if (!paid?.payments.some((p) => p.gateway === BILLING_GATEWAY && p.status === 'SUCCESS')) throw badRequest(`Order ${order.orderNo} was just paid or changed — refresh the page`);
  return paid;
}
