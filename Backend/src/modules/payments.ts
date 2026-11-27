import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { createModule } from '../lib/openapi';
import { ROLES } from '../lib/auth';
import { badRequest } from '../lib/http';
import { audit } from '../lib/audit';
import { PAYMENT_REFUND } from '../services/orders';
import { checkWithGateway, decideRefund, GATEWAY, getGateway, handleWebhook, paymentConfig, requestRefund } from '../services/payments';

/* ---------- public: checkout config + gateway webhook ---------- */
export const payments = createModule('/payments', 'Online payments');

payments.get('/config', {
  summary: 'Which online "Pay now" is available: RAZORPAY (live), DEMO (test only) or null (Billing wallet only)',
  access: 'public',
  handler: () => paymentConfig(),
});

payments.post('/razorpay/webhook', {
  summary: 'Razorpay webhook (payment.captured, order.paid, payment.failed). Signature: X-Razorpay-Signature over the raw body.',
  access: 'public',
  raw: true,
  handler: async ({ req, res }) => {
    const g = getGateway();
    const rawBody = (req as unknown as { rawBody?: Buffer }).rawBody;
    const sig = String(req.headers['x-razorpay-signature'] ?? '');
    if (!g || !rawBody || !sig || !g.verifyWebhook(rawBody, sig)) {
      await audit(req, 'PAYMENT.BAD_SIGNATURE', 'Payment', '-', undefined, { via: 'WEBHOOK' });
      res.status(400).json({ error: { code: 'BAD_SIGNATURE', message: 'Invalid webhook signature' } });
      return;
    }
    try {
      const result = await handleWebhook(req.body, req);
      res.json({ data: { ok: true, result } });
    } catch (e) {
      // 5xx makes Razorpay retry later
      console.error('Razorpay webhook failed', e);
      res.status(500).json({ error: { code: 'WEBHOOK_FAILED', message: 'Try again' } });
    }
  },
});

/* ---------- admin: Finance → Online payments ---------- */
export const adminPayments = createModule('/admin/payments', 'Admin · Online payments');
const istStart = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - 330 * 60_000);
const csvCell = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
type Raw = Record<string, unknown>;

const shape = (p: Prisma.PaymentGetPayload<{ include: { order: { select: { id: true; orderNo: true; invoiceNo: true; status: true; grandTotal: true; member: { select: { distributorCode: true; fullName: true } } } } } }>) => {
  const raw = (p.raw ?? {}) as Raw;
  return {
    id: p.id, createdAt: p.createdAt, status: p.status, amount: p.amount, gatewayOrderId: (raw.gatewayOrderId as string) ?? p.gatewayRef, paymentId: (raw.paymentId as string) ?? null, method: (raw.method as string) ?? null,
    needsRefund: !!raw.needsRefund, refundReason: (raw.refundReason as string) ?? null, lastError: (raw.lastError as string) ?? null, refund: (raw.refund as Raw) ?? null, refundedTo: (raw.refundedTo as string) ?? null,
    orderId: p.order.id, orderNo: p.order.orderNo, invoiceNo: p.order.invoiceNo, orderStatus: p.order.status, code: p.order.member?.distributorCode, name: p.order.member?.fullName,
  };
};
const INCLUDE = { order: { select: { id: true, orderNo: true, invoiceNo: true, status: true, grandTotal: true, member: { select: { distributorCode: true, fullName: true } } } } } as const;

adminPayments.get('/', {
  summary: 'All online (Razorpay) payments: CREATED / SUCCESS / FAILED / REFUNDED. ?toCheck=true = money that must go back. CSV with ?format=csv',
  access: ROLES.FINANCE,
  raw: true,
  query: z.object({
    status: z.enum(['CREATED', 'SUCCESS', 'FAILED', 'REFUNDED']).optional(),
    toCheck: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    q: z.string().trim().optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(25),
    format: z.enum(['json', 'csv']).default('json'),
  }),
  handler: async ({ query, res }) => {
    if (query.from && query.to && query.to < query.from) throw badRequest('"To" must be on or after "From"');
    const and: Prisma.PaymentWhereInput[] = [{ gateway: GATEWAY }];
    if (query.status) and.push({ status: query.status });
    if (query.toCheck) and.push({ status: 'SUCCESS' }, { raw: { path: ['needsRefund'], equals: true } });
    if (query.from || query.to) and.push({ createdAt: { gte: query.from ? istStart(query.from) : undefined, lt: query.to ? new Date(istStart(query.to).getTime() + 86_400_000) : undefined } });
    if (query.q) and.push({ OR: [{ gatewayRef: { contains: query.q } }, { raw: { path: ['paymentId'], equals: query.q } }, { order: { OR: [{ orderNo: { contains: query.q, mode: 'insensitive' } }, { member: { distributorCode: { contains: query.q, mode: 'insensitive' } } }] } }] });
    const where = { AND: and };
    const csv = query.format === 'csv';
    const [rows, total, counts] = await Promise.all([
      prisma.payment.findMany({ where, orderBy: { createdAt: 'desc' }, skip: csv ? 0 : (query.page - 1) * query.pageSize, take: csv ? 50_000 : query.pageSize, include: INCLUDE }),
      prisma.payment.count({ where }),
      prisma.payment.groupBy({ by: ['status'], where: { gateway: GATEWAY }, _count: true, _sum: { amount: true } }),
    ]);
    const items = rows.map(shape);
    const ids = items.map((i) => i.id);
    const pending = ids.length ? await prisma.pendingAction.findMany({ where: { action: PAYMENT_REFUND, entityId: { in: ids }, status: 'PENDING' }, select: { id: true, entityId: true } }) : [];
    const pend = new Map(pending.map((x) => [x.entityId, x.id]));
    if (csv) {
      const head = ['Date (IST)', 'Order', 'Invoice', 'Distributor ID', 'Name', 'Amount', 'Status', 'Gateway order', 'Gateway payment', 'Method', 'Needs refund', 'Reason', 'Refund id'];
      const body = items.map((r) => [new Date(new Date(r.createdAt).getTime() + 330 * 60_000).toISOString().replace('T', ' ').slice(0, 16), r.orderNo, r.invoiceNo, r.code, r.name, r.amount, r.status, r.gatewayOrderId, r.paymentId, r.method, r.needsRefund ? 'yes' : '', r.refundReason ?? r.lastError, r.refund?.id].map(csvCell).join(','));
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="online-payments-${query.from ?? 'start'}-${query.to ?? 'today'}.csv"`);
      res.send('﻿' + [head.join(','), ...body].join('\n'));
      return;
    }
    const toCheck = await prisma.payment.count({ where: { gateway: GATEWAY, status: 'SUCCESS', raw: { path: ['needsRefund'], equals: true } } });
    res.json({ data: { items: items.map((i) => ({ ...i, refundRequestId: pend.get(i.id) ?? null })), total, page: query.page, pageSize: query.pageSize, counts, toCheck, gatewayOn: !!getGateway(), demoOn: paymentConfig().online === 'DEMO' } });
  },
});

adminPayments.post('/:id/check', {
  summary: '"Check with Razorpay": fetch the payments of a stuck CREATED / FAILED payment and settle a captured one',
  access: ROLES.FINANCE,
  handler: ({ params, req }) => checkWithGateway(params.id, req),
});

adminPayments.post('/:id/refund', {
  summary: 'Ask for a refund of money that must go back (maker). A different staff member approves it.',
  access: ROLES.FINANCE,
  body: z.object({ reason: z.string().trim().min(5).max(300) }),
  handler: ({ params, body, user, req }) => requestRefund(params.id, body.reason, user.id, req),
});

adminPayments.get('/refunds', {
  summary: 'Refund requests (PENDING = waiting for the 2nd approval)',
  access: ROLES.FINANCE,
  query: z.object({ status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).default('PENDING') }),
  handler: async ({ query }) => {
    const list = await prisma.pendingAction.findMany({ where: { action: PAYMENT_REFUND, status: query.status }, orderBy: { createdAt: 'desc' }, take: 200 });
    const pays = await prisma.payment.findMany({ where: { id: { in: list.map((l) => l.entityId) } }, include: INCLUDE });
    const users = await prisma.user.findMany({ where: { id: { in: [...new Set(list.flatMap((l) => [l.requestedBy, l.decidedBy].filter(Boolean) as string[]))] } }, select: { id: true, email: true, mobile: true } });
    const who = (id: string | null) => (id ? users.find((u) => u.id === id)?.email ?? users.find((u) => u.id === id)?.mobile ?? id : null);
    return list.map((l) => {
      const p = pays.find((x) => x.id === l.entityId);
      return { id: l.id, status: l.status, createdAt: l.createdAt, decidedAt: l.decidedAt, reason: l.reason, payload: l.payload, requestedBy: l.requestedBy, requestedByName: who(l.requestedBy), decidedByName: who(l.decidedBy), payment: p ? shape(p) : null };
    });
  },
});

adminPayments.post('/refunds/:id/decision', {
  summary: 'Approve (refund now through the gateway) or reject a refund request — must be a different person than who asked',
  access: ROLES.FINANCE,
  body: z.object({ approve: z.boolean(), reason: z.string().trim().max(300).optional() }),
  handler: ({ params, body, user, req }) => decideRefund(params.id, body.approve, body.reason, user.id, req),
});
