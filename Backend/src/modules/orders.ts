import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { createModule, memberOnly, PageQuery } from '../lib/openapi';
import { badRequest, forbidden, notFound } from '../lib/http';
import { isStaff } from '../lib/auth';
import { env } from '../config/env';
import { BILLING_GATEWAY, createOrder, markOrderPaid, payFromBilling, requestReturn } from '../services/orders';
import { creditNoteFor, renderCreditNote, renderInvoice } from '../services/invoice';
import { reportFailure, startOnlinePayment, verifyCheckout } from '../services/payments';
import { audit } from '../lib/audit';
import { cancelOrder, deleteOrder } from '../services/orderRemove';
import { payerOfOrder } from '../services/shopFor';

const m = createModule('/orders', 'Orders');

m.post('/', {
  summary: 'Create an order (JOINING / UPGRADE use packageCode; REPURCHASE / RETAIL use items)',
  body: z
    .object({
      type: z.enum(['JOINING', 'UPGRADE', 'REPURCHASE', 'RETAIL']),
      packageCode: z.string().optional(),
      items: z.array(z.object({ productId: z.number().int(), qty: z.number().int().min(1).max(99) })).optional(),
      shipping: z.object({ name: z.string(), phone: z.string(), line1: z.string(), city: z.string(), state: z.string(), pincode: z.string() }).partial().optional(),
    })
    .openapi('CreateOrder'),
  handler: async ({ user, body, req }) => {
    const order = await createOrder({ memberId: memberOnly(user), ...body });
    await audit(req, 'ORDER.CREATE', 'Order', order.id, undefined, { type: body.type, total: order.grandTotal });
    return order;
  },
});

m.post('/:id/pay', {
  summary: 'DEMO payment gateway: marks the order as paid (replace with Razorpay / PayU / Cashfree webhook in production)',
  handler: async ({ user, params, req }) => {
    if (!env.DEMO_PAYMENTS || env.PAYMENT_GATEWAY !== 'demo') throw badRequest('Demo payments are switched off. Use "Pay now" (online) or pay from your Billing wallet.');
    const order = await prisma.order.findUnique({ where: { id: params.id } });
    if (!order) throw notFound('Order');
    if (order.memberId !== user.memberId && !isStaff(user)) throw forbidden();
    if (order.status === 'CANCELLED') throw badRequest(`Order ${order.orderNo} is cancelled and cannot be paid. Place a new order.`);
    const paid = await markOrderPaid(order.id, 'DEMO', `DEMO-${Date.now()}`);
    await audit(req, 'ORDER.PAID', 'Order', order.id, undefined, { gateway: 'DEMO' });
    return paid;
  },
});

m.post('/:id/pay/start', {
  summary: 'Online "Pay now": create the gateway order for the SERVER\'s total (re-used for 30 min). Returns the public checkout key.',
  handler: async ({ user, params, req }) => startOnlinePayment(params.id, memberOnly(user), req),
});

m.post('/:id/pay/verify', {
  summary: 'Online "Pay now": checkout result. The signature and the payment are checked with the gateway before the order is paid.',
  body: z.object({ razorpay_order_id: z.string().min(5).max(60), razorpay_payment_id: z.string().min(5).max(60), razorpay_signature: z.string().min(10).max(200) }),
  handler: async ({ user, params, body, req }) => verifyCheckout(params.id, memberOnly(user), body, req),
});

m.post('/:id/pay/failed', {
  summary: 'Online "Pay now": the checkout window reported a failure (logged only; the order stays unpaid)',
  body: z.object({ razorpay_order_id: z.string().max(60).optional(), description: z.string().max(300).optional() }),
  handler: async ({ user, params, body, req }) => reportFailure(params.id, memberOnly(user), body, req),
});

m.post('/:id/pay-billing', {
  summary: 'Pay my unpaid order from my Billing wallet (admin credits + added funds). The income wallet can not pay orders.',
  handler: async ({ user, params, req }) => {
    const memberId = memberOnly(user);
    const paid = await payFromBilling(params.id, memberId);
    await audit(req, 'ORDER.PAID', 'Order', params.id, undefined, { gateway: BILLING_GATEWAY, amount: paid?.grandTotal });
    await audit(req, 'WALLET.BILLING_SPEND', 'Member', memberId, undefined, { orderId: params.id, orderNo: paid?.orderNo, amount: paid?.grandTotal });
    return paid;
  },
});

m.get('/my', {
  summary: 'My orders (cancelled orders are hidden unless showCancelled=true)',
  query: PageQuery.extend({
    type: z.enum(['JOINING', 'UPGRADE', 'REPURCHASE', 'RETAIL']).optional(),
    showCancelled: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  }),
  handler: async ({ user, query }) => {
    const memberId = memberOnly(user);
    const where = { memberId, type: query.type, ...(query.showCancelled ? {} : { status: { not: 'CANCELLED' as const } }) };
    const [items, total, cancelled] = await Promise.all([
      prisma.order.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (query.page - 1) * query.pageSize, take: query.pageSize, include: { returns: true, _count: { select: { items: true } }, payments: { where: { status: { in: ['SUCCESS', 'REFUNDED'] }, gateway: BILLING_GATEWAY }, select: { raw: true } } } }),
      prisma.order.count({ where }),
      prisma.order.count({ where: { memberId, type: query.type, status: 'CANCELLED' } }),
    ]);
    // why a cancelled order was cancelled (e.g. "not paid within 7 days") — the member's notice
    const cancelledIds = items.filter((o) => o.status === 'CANCELLED').map((o) => o.id);
    const logs = cancelledIds.length ? await prisma.auditLog.findMany({ where: { action: 'ORDER.CANCEL', entityId: { in: cancelledIds } }, select: { entityId: true, after: true } }) : [];
    const why = new Map(logs.map((l) => [l.entityId, l.after as { by?: string; reason?: string } | null]));
    const autoCancelled = await prisma.auditLog.count({ where: { action: 'ORDER.CANCEL', createdAt: { gte: new Date(Date.now() - 30 * 86_400_000) }, entityId: { in: (await prisma.order.findMany({ where: { memberId, status: 'CANCELLED' }, select: { id: true } })).map((o) => o.id) }, after: { path: ['by'], equals: 'SYSTEM' } } });
    return {
      items: items.map(({ payments, ...o }) => {
        const by = payments.map((p) => p.raw as Record<string, string> | null).find((r) => r?.source === 'MEMBER_FOR_OTHER');
        return { ...o, cancelReason: why.get(o.id)?.reason ?? null, cancelledBy: why.get(o.id)?.by ?? null, paidBy: by ? { code: by.payerCode, name: by.payerName } : null };
      }),
      total, page: query.page, pageSize: query.pageSize, cancelledCount: cancelled, autoCancelledLast30Days: autoCancelled,
    };
  },
});

m.post('/:id/cancel', {
  summary: 'Cancel my unpaid order (paid orders go through a return)',
  body: z.object({ reason: z.string().trim().max(300).optional() }),
  handler: async ({ user, params, body, req }) =>
    cancelOrder(params.id, req, { memberId: memberOnly(user), by: 'MEMBER', reason: body.reason || 'Cancelled by distributor' }),
});

m.delete('/:id', {
  summary: 'Remove my CANCELLED order from my order list (only if it was never paid)',
  handler: async ({ user, params, req }) =>
    deleteOrder(params.id, req, { memberId: memberOnly(user), by: 'MEMBER', reason: 'Removed by distributor' }),
});

m.get('/:id', {
  summary: 'Order detail',
  handler: async ({ user, params }) => {
    const o = await prisma.order.findUnique({
      where: { id: params.id },
      include: { items: { include: { product: { select: { name: true, sku: true, hsnCode: true } } } }, payments: true, returns: true, member: { select: { distributorCode: true, fullName: true } } },
    });
    if (!o) throw notFound('Order');
    if (o.memberId !== user.memberId && !isStaff(user)) throw forbidden();
    const refunded = o.returns.find((r) => r.status === 'REFUNDED');
    const cn = refunded ? await creditNoteFor(refunded.id) : null;
    // never send gateway internals / staff ids to the browser: only what the member needs
    const by = await payerOfOrder(o.id);
    return { ...o, payments: o.payments.map((p) => ({ id: p.id, gateway: p.gateway, amount: p.amount, status: p.status, createdAt: p.createdAt })), creditNoteNo: cn?.creditNoteNo ?? null, paidBy: by ? { code: by.code, name: by.name } : null };
  },
});

m.get('/:id/invoice', {
  summary: 'Printable GST invoice (HTML)',
  raw: true,
  handler: async ({ user, params, res }) => {
    const o = await prisma.order.findUnique({ where: { id: params.id } });
    if (!o) throw notFound('Order');
    // the member who paid an order for someone else may open its invoice too
    if (o.memberId !== user.memberId && !isStaff(user) && (await payerOfOrder(o.id))?.memberId !== user.memberId) throw forbidden();
    if (!o.invoiceNo) throw badRequest('Invoice is generated after payment');
    res.type('html').send(await renderInvoice(o.id));
  },
});

m.get('/:id/credit-note', {
  summary: 'Credit note of my returned order (HTML)',
  raw: true,
  handler: async ({ user, params, res }) => {
    const o = await prisma.order.findUnique({ where: { id: params.id }, include: { returns: { where: { status: 'REFUNDED' } } } });
    if (!o) throw notFound('Order');
    if (o.memberId !== user.memberId && !isStaff(user)) throw forbidden();
    const rr = o.returns[0];
    if (!rr || !(await creditNoteFor(rr.id))) throw badRequest('There is no credit note for this order');
    res.type('html').send(await renderCreditNote(rr.id));
  },
});

m.post('/:id/return', {
  summary: 'Request a return within the cooling-off period',
  body: z.object({ reason: z.string().min(5) }),
  handler: async ({ user, params, body, req }) => {
    const r = await requestReturn(params.id, memberOnly(user), body.reason);
    await audit(req, 'ORDER.RETURN_REQUEST', 'Order', params.id, undefined, { reason: body.reason });
    return r;
  },
});

export default m;
