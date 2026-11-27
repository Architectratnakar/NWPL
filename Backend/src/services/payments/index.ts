/**
 * Members' online "Pay now" (Razorpay Standard Checkout).
 *
 *  start   → a gateway order for the SERVER's grand total + a Payment row (CREATED, gatewayRef = gateway order id)
 *  verify  → the checkout signature is checked, the payment is fetched from the gateway (captured, amount, order id)
 *  webhook → the same, when the browser was closed before verify
 *  settle  → markOrderPaid() turns that Payment row SUCCESS — once, however often verify / webhook arrive.
 *
 * Money that arrives for a cancelled / already-paid order, or with a wrong amount, is NOT used to pay the order:
 * the payment is kept as SUCCESS with raw.needsRefund = true and shows in Finance → Online payments → To check.
 * Refunds go through the gateway after a SECOND staff member approves (maker-checker).
 */
import type { Request } from 'express';
import { Prisma } from '@prisma/client';
import { env } from '../../config/env';
import { prisma } from '../../lib/prisma';
import { audit } from '../../lib/audit';
import { badRequest, forbidden, notFound } from '../../lib/http';
import { markOrderPaid, PAYMENT_REFUND } from '../orders';
import { razorpay } from './razorpay';
import type { GatewayPayment, PaymentGateway } from './gateway';

export const GATEWAY = 'RAZORPAY';
const REUSE_MINUTES = 30;
const paise = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v).mul(100).toDecimalPlaces(0).toNumber();
type Raw = Record<string, unknown>;

/** The live gateway, or null when online payment is not set up */
export function getGateway(): PaymentGateway | null {
  const set = (v: string) => !!v && !v.startsWith('<');
  if (env.PAYMENT_GATEWAY === 'razorpay' && set(env.RAZORPAY_KEY_ID) && set(env.RAZORPAY_KEY_SECRET)) return razorpay;
  return null;
}
function gw() {
  const g = getGateway();
  if (!g) throw badRequest('Online payment is not switched on. Pay from your Billing wallet, or contact the office.');
  return g;
}

/** What the member's "Pay now" can do */
export function paymentConfig() {
  const g = getGateway();
  if (g) return { online: 'RAZORPAY' as const, keyId: g.keyId, brand: env.PAYMENT_BRAND_NAME };
  if (env.PAYMENT_GATEWAY === 'demo' && env.DEMO_PAYMENTS) return { online: 'DEMO' as const, keyId: null, brand: env.PAYMENT_BRAND_NAME };
  return { online: null, keyId: null, brand: env.PAYMENT_BRAND_NAME };
}

/** Step 1: create (or re-use) the gateway order for the member's unpaid order */
export async function startOnlinePayment(orderId: string, memberId: string, req: Request) {
  const g = gw();
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { member: { include: { user: { select: { mobile: true, email: true } } } } } });
  if (!order || order.memberId !== memberId) throw notFound('Order');
  if (order.status === 'CANCELLED') throw badRequest(`Order ${order.orderNo} is cancelled and cannot be paid. Place a new order.`);
  if (order.status !== 'PENDING_PAYMENT') throw badRequest(`Order ${order.orderNo} is already paid`);
  if (new Prisma.Decimal(order.grandTotal).lte(0)) throw badRequest('Nothing to pay');
  const amount = order.grandTotal;
  const recent = await prisma.payment.findFirst({
    where: { orderId, gateway: GATEWAY, status: 'CREATED', amount, createdAt: { gte: new Date(Date.now() - REUSE_MINUTES * 60_000) } },
    orderBy: { createdAt: 'desc' },
  });
  let gatewayOrderId = recent?.gatewayRef ?? null;
  if (!gatewayOrderId) {
    const go = await g.createOrder(paise(amount), order.orderNo, { orderNo: order.orderNo, distributor: order.member?.distributorCode ?? '' });
    if (go.amount !== paise(amount)) throw badRequest('The payment gateway returned a different amount — please try again');
    await prisma.payment.create({ data: { orderId, gateway: GATEWAY, gatewayRef: go.id, amount, status: 'CREATED', raw: { gatewayOrder: { id: go.id, amount: go.amount, currency: go.currency, status: go.status }, startedBy: memberId } } });
    gatewayOrderId = go.id;
    await audit(req, 'PAYMENT.START', 'Order', orderId, undefined, { gateway: GATEWAY, gatewayOrderId: go.id, amount: amount.toString() });
  }
  return {
    gateway: GATEWAY, keyId: g.keyId, gatewayOrderId, razorpayOrderId: gatewayOrderId, amount: paise(amount), currency: 'INR',
    orderNo: order.orderNo, brand: env.PAYMENT_BRAND_NAME, name: order.member?.fullName ?? '', mobile: order.member?.user.mobile ?? '', email: order.member?.user.email ?? '',
  };
}

export type SettleResult = 'PAID' | 'ALREADY_PAID' | 'PENDING' | 'FAILED' | 'FLAGGED' | 'UNKNOWN';

async function flag(paymentRowId: string, gp: GatewayPayment, reason: string, req: Request | null) {
  const row = await prisma.payment.findUniqueOrThrow({ where: { id: paymentRowId } });
  await prisma.payment.update({
    where: { id: row.id },
    data: { status: 'SUCCESS', raw: { ...((row.raw as Raw) ?? {}), paymentId: gp.id, method: gp.method, capturedAmount: gp.amount, needsRefund: true, refundReason: reason, flaggedAt: new Date().toISOString() } },
  });
  await audit(req, 'PAYMENT.NEEDS_REFUND', 'Payment', row.id, undefined, { orderId: row.orderId, paymentId: gp.id, amount: gp.amount / 100, reason });
}

/**
 * Pay the order with a captured gateway payment — idempotent (verify + webhook + "check" may all arrive).
 */
export async function settleGatewayPayment(gatewayOrderId: string, gatewayPaymentId: string, via: 'VERIFY' | 'WEBHOOK' | 'CHECK', req: Request | null): Promise<SettleResult> {
  const g = gw();
  const row = await prisma.payment.findUnique({ where: { gatewayRef: gatewayOrderId } });
  if (!row || row.gateway !== GATEWAY) return 'UNKNOWN';
  const raw = (row.raw as Raw) ?? {};
  if (row.status === 'SUCCESS' && raw.paymentId === gatewayPaymentId) return raw.needsRefund ? 'FLAGGED' : 'ALREADY_PAID';
  if (row.status === 'REFUNDED') return 'FLAGGED';

  let gp = await g.fetchPayment(gatewayPaymentId);
  if (gp.orderId !== gatewayOrderId) throw badRequest('This payment belongs to another order');
  if (gp.status === 'authorized') gp = await g.capture(gp.id, gp.amount);
  if (gp.status === 'failed') {
    await prisma.payment.updateMany({ where: { id: row.id, status: 'CREATED' }, data: { status: 'FAILED', raw: { ...raw, lastError: gp.errorDescription ?? 'Payment failed', lastPaymentId: gp.id } } });
    return 'FAILED';
  }
  if (gp.status !== 'captured') return 'PENDING';

  // a second, different payment on the same gateway order (member paid twice): keep it apart and refund it
  if (row.status === 'SUCCESS' && raw.paymentId && raw.paymentId !== gp.id) {
    const exists = await prisma.payment.findUnique({ where: { gatewayRef: gp.id } });
    if (!exists) {
      const extra = await prisma.payment.create({ data: { orderId: row.orderId, gateway: GATEWAY, gatewayRef: gp.id, amount: new Prisma.Decimal(gp.amount).div(100), status: 'SUCCESS', raw: { paymentId: gp.id, method: gp.method, gatewayOrderId, needsRefund: true, refundReason: 'Paid twice for the same order', flaggedAt: new Date().toISOString() } } });
      await audit(req, 'PAYMENT.NEEDS_REFUND', 'Payment', extra.id, undefined, { orderId: row.orderId, paymentId: gp.id, reason: 'Paid twice' });
    }
    return 'FLAGGED';
  }

  if (gp.amount !== paise(row.amount) || gp.currency !== 'INR') {
    await flag(row.id, gp, `Amount does not match (paid ₹${gp.amount / 100}, order ₹${row.amount})`, req);
    return 'FLAGGED';
  }

  await markOrderPaid(row.orderId, GATEWAY, undefined, 'system:gateway', {
    paymentId: row.id,
    raw: { paymentId: gp.id, method: gp.method, capturedAt: new Date().toISOString(), via },
  });
  const after = await prisma.payment.findUniqueOrThrow({ where: { id: row.id } });
  if (after.status === 'SUCCESS' && (after.raw as Raw)?.paymentId === gp.id) {
    await audit(req, 'ORDER.PAID', 'Order', row.orderId, undefined, { gateway: GATEWAY, paymentId: gp.id, amount: row.amount.toString(), via });
    return 'PAID';
  }
  // the order was cancelled or paid another way meanwhile: the money must go back
  const o = await prisma.order.findUnique({ where: { id: row.orderId }, select: { status: true, orderNo: true } });
  await flag(row.id, gp, o?.status === 'CANCELLED' ? `Order ${o.orderNo} was cancelled before the payment arrived` : `Order ${o?.orderNo} was already paid another way`, req);
  return 'FLAGGED';
}

/** Step 2 (browser): checkout handler result */
export async function verifyCheckout(orderId: string, memberId: string, b: { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string }, req: Request) {
  const g = gw();
  const row = await prisma.payment.findUnique({ where: { gatewayRef: b.razorpay_order_id }, include: { order: { select: { memberId: true } } } });
  if (!row || row.orderId !== orderId) throw notFound('Payment');
  if (row.order.memberId !== memberId) throw forbidden();
  if (!g.verifyCheckout(b.razorpay_order_id, b.razorpay_payment_id, b.razorpay_signature)) {
    await audit(req, 'PAYMENT.BAD_SIGNATURE', 'Payment', row.id, undefined, { via: 'VERIFY', paymentId: b.razorpay_payment_id });
    throw badRequest('The payment could not be verified. If money was taken it will be checked by the office.');
  }
  const status = await settleGatewayPayment(b.razorpay_order_id, b.razorpay_payment_id, 'VERIFY', req);
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { id: true, orderNo: true, status: true, invoiceNo: true, grandTotal: true } });
  return { status, order };
}

/** The checkout window reported a failure (no money taken) */
export async function reportFailure(orderId: string, memberId: string, b: { razorpay_order_id?: string; description?: string }, req: Request) {
  if (!b.razorpay_order_id) return { ok: true };
  const row = await prisma.payment.findUnique({ where: { gatewayRef: b.razorpay_order_id }, include: { order: { select: { memberId: true } } } });
  if (!row || row.orderId !== orderId || row.order.memberId !== memberId) return { ok: true };
  await audit(req, 'PAYMENT.CHECKOUT_FAILED', 'Payment', row.id, undefined, { description: b.description?.slice(0, 200) });
  return { ok: true };
}

/** Webhook from the gateway (signature already checked) */
export async function handleWebhook(event: { event?: string; payload?: { payment?: { entity?: Raw }; order?: { entity?: Raw } } }, req: Request) {
  const p = event.payload?.payment?.entity;
  const gatewayOrderId = (p?.order_id as string) ?? (event.payload?.order?.entity?.id as string);
  const paymentId = p?.id as string | undefined;
  await audit(req, 'PAYMENT.WEBHOOK', 'Payment', gatewayOrderId ?? '-', undefined, { event: event.event, paymentId });
  if (!gatewayOrderId || !paymentId) return 'IGNORED';
  if (event.event === 'payment.captured' || event.event === 'order.paid' || event.event === 'payment.authorized') return settleGatewayPayment(gatewayOrderId, paymentId, 'WEBHOOK', req);
  if (event.event === 'payment.failed') {
    const row = await prisma.payment.findUnique({ where: { gatewayRef: gatewayOrderId } });
    if (row) await prisma.payment.updateMany({ where: { id: row.id, status: 'CREATED' }, data: { status: 'FAILED', raw: { ...((row.raw as Raw) ?? {}), lastError: (p?.error_description as string) ?? 'Payment failed', lastPaymentId: paymentId } } });
    return 'FAILED';
  }
  return 'IGNORED';
}

/** Finance: ask the gateway again about a stuck CREATED / FAILED payment */
export async function checkWithGateway(paymentRowId: string, req: Request) {
  const g = gw();
  const row = await prisma.payment.findUnique({ where: { id: paymentRowId } });
  if (!row || row.gateway !== GATEWAY || !row.gatewayRef) throw notFound('Online payment');
  const raw = (row.raw as Raw) ?? {};
  const gatewayOrderId = (raw.gatewayOrderId as string) ?? row.gatewayRef;
  const list = await g.orderPayments(gatewayOrderId);
  await audit(req, 'PAYMENT.CHECK', 'Payment', row.id, undefined, { found: list.map((x) => `${x.id}:${x.status}`) });
  const results: { paymentId: string; status: string; result: SettleResult }[] = [];
  for (const x of list.filter((y) => y.status === 'captured' || y.status === 'authorized')) results.push({ paymentId: x.id, status: x.status, result: await settleGatewayPayment(gatewayOrderId, x.id, 'CHECK', req) });
  if (!results.length && row.status === 'CREATED' && list.length && list.every((y) => y.status === 'failed')) {
    await prisma.payment.update({ where: { id: row.id }, data: { status: 'FAILED', raw: { ...raw, lastError: list[list.length - 1].errorDescription ?? 'Payment failed' } } });
  }
  return { gatewayPayments: list.map((x) => ({ id: x.id, status: x.status, amount: x.amount / 100, method: x.method })), results, payment: await prisma.payment.findUnique({ where: { id: row.id } }) };
}

/** Maker: ask for a gateway refund of a payment that must go back (flagged, or an approved return) */
export async function requestRefund(paymentRowId: string, reason: string, actorId: string, req: Request) {
  const row = await prisma.payment.findUnique({ where: { id: paymentRowId }, include: { order: { select: { orderNo: true } } } });
  if (!row || row.gateway !== GATEWAY) throw notFound('Online payment');
  const raw = (row.raw as Raw) ?? {};
  if (row.status !== 'SUCCESS' || !raw.paymentId) throw badRequest('Only a received online payment can be refunded');
  if (!raw.needsRefund) throw badRequest('This payment paid its order. Approve a return of the order to refund it.');
  const open = await prisma.pendingAction.findFirst({ where: { action: PAYMENT_REFUND, entityId: row.id, status: 'PENDING' } });
  if (open) throw badRequest('A refund request for this payment is already waiting for approval');
  const pa = await prisma.pendingAction.create({ data: { action: PAYMENT_REFUND, entity: 'Payment', entityId: row.id, requestedBy: actorId, payload: { amount: row.amount.toString(), orderId: row.orderId, orderNo: row.order.orderNo, reason: reason || String(raw.refundReason ?? 'Refund'), source: 'NEEDS_REFUND' } } });
  await audit(req, 'PAYMENT.REFUND_REQUEST', 'Payment', row.id, undefined, { amount: row.amount.toString(), reason });
  return pa;
}

/** Checker: approve (refund through the gateway now) or reject a refund request. Must be a different person. */
export async function decideRefund(actionId: string, approve: boolean, reason: string | undefined, actorId: string, req: Request) {
  const pa = await prisma.pendingAction.findUnique({ where: { id: actionId } });
  if (!pa || pa.action !== PAYMENT_REFUND) throw notFound('Refund request');
  if (pa.status !== 'PENDING') throw badRequest('This refund request is already decided');
  if (pa.requestedBy === actorId) throw forbidden('A different staff member must approve this refund (maker-checker)');
  if (!approve) {
    if (!reason || reason.trim().length < 5) throw badRequest('Write why the refund is rejected (at least 5 characters)');
    await prisma.pendingAction.update({ where: { id: pa.id }, data: { status: 'REJECTED', decidedBy: actorId, decidedAt: new Date(), reason: reason.trim() } });
    await audit(req, 'PAYMENT.REFUND_REJECT', 'Payment', pa.entityId, undefined, { reason });
    return { ok: true, status: 'REJECTED' };
  }
  const row = await prisma.payment.findUniqueOrThrow({ where: { id: pa.entityId } });
  const raw = (row.raw as Raw) ?? {};
  if (row.status !== 'SUCCESS' || !raw.paymentId) throw badRequest('This payment can not be refunded any more');
  // claim the request first so two approvals at once can not refund twice
  const claim = await prisma.pendingAction.updateMany({ where: { id: pa.id, status: 'PENDING' }, data: { status: 'APPROVED', decidedBy: actorId, decidedAt: new Date() } });
  if (claim.count !== 1) throw badRequest('This refund request is already decided');
  let refund;
  try {
    refund = await gw().refund(String(raw.paymentId), paise(row.amount), { orderId: row.orderId, reason: String((pa.payload as Raw).reason ?? '') });
  } catch (e) {
    await prisma.pendingAction.update({ where: { id: pa.id }, data: { status: 'PENDING', decidedBy: null, decidedAt: null } });
    throw e;
  }
  await prisma.payment.update({ where: { id: row.id }, data: { status: 'REFUNDED', raw: { ...raw, needsRefund: false, refund: { id: refund.id, status: refund.status, amount: refund.amount / 100, at: new Date().toISOString(), requestedBy: pa.requestedBy, approvedBy: actorId } } } });
  await audit(req, 'PAYMENT.REFUND', 'Payment', row.id, undefined, { refundId: refund.id, amount: refund.amount / 100, approvedBy: actorId, requestedBy: pa.requestedBy });
  return { ok: true, status: 'REFUNDED', refundId: refund.id };
}
