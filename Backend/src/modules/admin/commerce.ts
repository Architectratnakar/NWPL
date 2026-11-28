import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { createModule, PageQuery } from '../../lib/openapi';
import { ROLES } from '../../lib/auth';
import { badRequest, notFound } from '../../lib/http';
import { audit } from '../../lib/audit';
import { ensurePackagePriceOptional } from '../../lib/dbcheck';
import { approveReturn, currentPrices, ONLINE_GATEWAYS, packagePrice } from '../../services/orders';
import { markPaidAtOffice, OFFICE_MODES } from '../../services/officeBilling';
import { creditNoteFor, renderCreditNote } from '../../services/invoice';
import { autoCancelUnpaid } from '../../services/autoCancel';
import { cancelOrder, deleteOrder, orderDeleteBlockers } from '../../services/orderRemove';

/* ======================= PRODUCTS ======================= */
export const products = createModule('/admin/products', 'Admin · Products');

products.get('/', {
  summary: 'All products with current price',
  access: ROLES.STAFF,
  handler: async () => {
    const list = await prisma.product.findMany({ orderBy: { id: 'asc' } });
    const prices = await currentPrices();
    return list.map((p) => {
      const pr = prices.get(p.id);
      return { ...p, mrp: pr?.mrp ?? null, dp: pr?.dp ?? null, bv: pr?.bv ?? null, priceFrom: pr?.effectiveFrom ?? null };
    });
  },
});

const ProductBody = z.object({
  sku: z.string().min(2), name: z.string().min(2), category: z.string().optional().nullable(), hsnCode: z.string().optional().nullable(),
  gstRate: z.number().min(0).max(28), description: z.string().optional().nullable(), isActive: z.boolean().default(true), stock: z.number().int().min(0).default(0),
});
const PriceBody = z.object({ mrp: z.number().positive(), dp: z.number().positive(), bv: z.number().min(0) }).refine((v) => v.dp <= v.mrp, 'DP cannot be more than MRP');

products.post('/', {
  summary: 'Create a product with its first price',
  access: ROLES.OPS,
  body: ProductBody.extend({ price: PriceBody }),
  handler: async ({ body, req }) => {
    const { price, ...data } = body;
    const p = await prisma.product.create({ data: { ...data, prices: { create: price } } });
    await audit(req, 'PRODUCT.CREATE', 'Product', String(p.id), undefined, body);
    return p;
  },
});

products.patch('/:id', {
  summary: 'Edit product details (not price)',
  access: ROLES.OPS,
  body: ProductBody.partial(),
  handler: async ({ params, body, req }) => {
    const before = await prisma.product.findUnique({ where: { id: Number(params.id) } });
    if (!before) throw notFound('Product');
    const p = await prisma.product.update({ where: { id: before.id }, data: body });
    await audit(req, 'PRODUCT.UPDATE', 'Product', params.id, before, body);
    return p;
  },
});

products.post('/:id/prices', {
  summary: 'Set a new price version (old orders keep their old price & BV)',
  access: ROLES.OPS,
  body: PriceBody,
  handler: async ({ params, body, req }) => {
    const id = Number(params.id);
    const now = new Date();
    await prisma.$transaction([
      prisma.productPrice.updateMany({ where: { productId: id, effectiveTo: null }, data: { effectiveTo: now } }),
      prisma.productPrice.create({ data: { productId: id, ...body, effectiveFrom: now } }),
    ]);
    await audit(req, 'PRODUCT.PRICE', 'Product', params.id, undefined, body);
    return prisma.productPrice.findMany({ where: { productId: id }, orderBy: { effectiveFrom: 'desc' } });
  },
});

products.get('/:id/prices', {
  summary: 'Price history',
  access: ROLES.STAFF,
  handler: ({ params }) => prisma.productPrice.findMany({ where: { productId: Number(params.id) }, orderBy: { effectiveFrom: 'desc' } }),
});

/* ======================= PACKAGES ======================= */
export const packages = createModule('/admin/packages', 'Admin · Packages');

packages.get('/', {
  summary: 'Packages with bundles (price is null when no fixed price is set)',
  access: ROLES.STAFF,
  handler: async () => {
    const list = await prisma.package.findMany({ orderBy: { id: 'asc' }, include: { items: { include: { product: { select: { id: true, name: true, sku: true } } } } } });
    return Promise.all(list.map(async (p) => ({ ...p, productsTotal: (await packagePrice(p)).productsTotal })));
  },
});

packages.put('/:id', {
  summary: 'Update a package: name, price, BV, active and product bundle',
  access: ROLES.SUPER,
  body: z.object({
    name: z.string().min(3),
    price: z.number().positive().nullable().optional().openapi({ description: 'Optional. Empty = no fixed price; buyers pay the current DP of the products.' }),
    bv: z.number().positive(),
    isActive: z.boolean(),
    items: z.array(z.object({ productId: z.number().int(), qty: z.number().int().min(1) })),
  }),
  handler: async ({ params, body, req }) => {
    const id = Number(params.id);
    const before = await prisma.package.findUnique({ where: { id }, include: { items: true } });
    if (!before) throw notFound('Package');
    // Price is optional and is saved EMPTY when not given.
    // Buyers of a package without a price pay the current DP of its products (see packagePrice()).
    const price = body.price ?? null;
    if (price === null && !body.items.length) throw badRequest('Enter a price or add products — otherwise there is nothing to charge');
    const save = () =>
      prisma.$transaction([
        prisma.packageItem.deleteMany({ where: { packageId: id } }),
        prisma.package.update({ where: { id }, data: { name: body.name, price, bv: body.bv, isActive: body.isActive, items: { create: body.items } } }),
      ]);
    try {
      await save();
    } catch (e) {
      // Older database where price is still required → apply the (safe) update once and save again
      const code = (e as { code?: string }).code;
      const notNull = code === 'P2011' || /null value|not-null|NOT NULL/i.test((e as Error).message ?? '');
      if (price !== null || !notNull || (await ensurePackagePriceOptional()) !== 'applied') throw e;
      await save();
    }
    await audit(req, 'PACKAGE.UPDATE', 'Package', params.id, before, { ...body, price });
    return { ok: true, price, fixedPrice: price !== null };
  },
});

/* ======================= RANKS & REWARDS ======================= */
export const ranks = createModule('/admin/ranks', 'Admin · Ranks');

ranks.get('/', {
  summary: 'Rank master with achiever counts',
  access: ROLES.STAFF,
  handler: async () => {
    const [list, counts] = await Promise.all([prisma.rank.findMany({ orderBy: { id: 'asc' } }), prisma.memberRank.groupBy({ by: ['rankId'], _count: true })]);
    return list.map((r) => ({ ...r, achievers: counts.find((c) => c.rankId === r.id)?._count ?? 0 }));
  },
});

ranks.put('/:id', {
  summary: 'Edit rank threshold / bonus / reward',
  access: ROLES.SUPER,
  body: z.object({ name: z.string(), nameHi: z.string().optional().nullable(), thresholdBv: z.number().positive(), bonusAmount: z.number().min(0), reward: z.string().optional().nullable(), confirmed: z.boolean() }),
  handler: async ({ params, body, req }) => {
    const before = await prisma.rank.findUnique({ where: { id: Number(params.id) } });
    if (!before) throw notFound('Rank');
    await prisma.rank.update({ where: { id: before.id }, data: body });
    await audit(req, 'RANK.UPDATE', 'Rank', params.id, before, body);
    return { ok: true };
  },
});

ranks.get('/achievers', {
  summary: 'Rank achievers & reward fulfilment',
  access: ROLES.STAFF,
  query: PageQuery.extend({ rankId: z.coerce.number().optional(), rewardStatus: z.string().optional() }),
  handler: async ({ query }) => {
    const where: Prisma.MemberRankWhereInput = { rankId: query.rankId, rewardStatus: query.rewardStatus };
    const [items, total] = await Promise.all([
      prisma.memberRank.findMany({ where, orderBy: { achievedAt: 'desc' }, skip: (query.page - 1) * query.pageSize, take: query.pageSize, include: { rank: true, member: { select: { distributorCode: true, fullName: true } } } }),
      prisma.memberRank.count({ where }),
    ]);
    return { items, total, page: query.page, pageSize: query.pageSize };
  },
});

ranks.patch('/achievers/:id', {
  summary: 'Update reward status (PENDING → CONFIRMED → COMPLETED / CASH_OPTION)',
  access: ROLES.OPS,
  body: z.object({ rewardStatus: z.enum(['PENDING', 'CONFIRMED', 'COMPLETED', 'CASH_OPTION']) }),
  handler: async ({ params, body, req }) => {
    await prisma.memberRank.update({ where: { id: params.id }, data: body });
    await audit(req, 'REWARD.UPDATE', 'MemberRank', params.id, undefined, body);
    return { ok: true };
  },
});

/* ======================= ORDERS & RETURNS ======================= */
export const orders = createModule('/admin/orders', 'Admin · Orders');

orders.get('/', {
  summary: 'All orders',
  access: ROLES.STAFF,
  query: PageQuery.extend({
    q: z.string().optional(),
    type: z.enum(['JOINING', 'UPGRADE', 'REPURCHASE', 'RETAIL']).optional(),
    status: z.enum(['PENDING_PAYMENT', 'PAID', 'INVOICED', 'SHIPPED', 'DELIVERED', 'CANCELLED', 'RETURNED']).optional(),
    showCancelled: z.enum(['true', 'false']).default('false').transform((v) => v === 'true').openapi({ description: 'Cancelled orders are hidden unless this is true or status=CANCELLED' }),
  }),
  handler: async ({ query }) => {
    const where: Prisma.OrderWhereInput = {
      type: query.type,
      status: query.status ?? (query.showCancelled ? undefined : { not: 'CANCELLED' }),
      ...(query.q ? { OR: [{ orderNo: { contains: query.q.toUpperCase() } }, { invoiceNo: { contains: query.q.toUpperCase() } }, { member: { distributorCode: { contains: query.q.toUpperCase() } } }] } : {}),
    };
    const [items, total] = await Promise.all([
      prisma.order.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (query.page - 1) * query.pageSize, take: query.pageSize, include: { member: { select: { distributorCode: true, fullName: true } }, payments: { where: { status: { in: ['SUCCESS', 'REFUNDED'] } }, select: { gateway: true, raw: true } } } }),
      prisma.order.count({ where }),
    ]);
    return { items, total, page: query.page, pageSize: query.pageSize };
  },
});

orders.patch('/:id/status', {
  summary: 'Move an order through dispatch (SHIPPED / DELIVERED / CANCELLED) or mark a pending order paid (cash at franchise)',
  access: ROLES.OPS,
  body: z.object({
    status: z.enum(['PAID', 'SHIPPED', 'DELIVERED', 'CANCELLED']),
    note: z.string().optional(),
    /** required for PAID: how the money was received at the office */
    payment: z.object({ mode: z.enum(OFFICE_MODES), reference: z.string().trim().max(40).optional(), paidOn: z.string().optional(), bank: z.string().trim().max(60).optional(), note: z.string().trim().max(200).optional() }).optional(),
  }),
  handler: async ({ params, body, req, user }) => {
    const o = await prisma.order.findUnique({ where: { id: params.id } });
    if (!o) throw notFound('Order');
    if (body.status === 'PAID') {
      if (o.status !== 'PENDING_PAYMENT') throw badRequest('Only unpaid orders can be marked paid');
      if (!body.payment) throw badRequest('Choose how the money was received (cash, UPI, card, bank transfer or cheque)');
      await markPaidAtOffice(o.id, body.payment, { id: user.id, name: user.name }, req);
      return { ok: true };
    } else if (body.status === 'CANCELLED') {
      if (!body.note || body.note.trim().length < 5) throw badRequest('Write why the order is cancelled (at least 5 characters)');
      await cancelOrder(o.id, req, { by: 'ADMIN', reason: body.note.trim() }); // writes its own audit row
      return { ok: true };
    } else {
      if (!['INVOICED', 'PAID', 'SHIPPED'].includes(o.status)) throw badRequest(`Cannot move a ${o.status} order to ${body.status}`);
      await prisma.order.update({ where: { id: o.id }, data: { status: body.status } });
    }
    await audit(req, 'ORDER.STATUS', 'Order', o.id, { status: o.status }, body);
    return { ok: true };
  },
});

orders.get('/:id/delete-check', {
  summary: 'Super Admin: can this order be deleted? Lists what is blocking it',
  access: ROLES.SUPER,
  handler: async ({ params }) => {
    const { order, blockers } = await orderDeleteBlockers(params.id);
    return { orderNo: order.orderNo, status: order.status, amount: order.grandTotal, member: order.member, canDelete: blockers.length === 0, blockers };
  },
});

orders.delete('/:id', {
  summary: 'Super Admin: delete an order that was never paid (PENDING_PAYMENT or CANCELLED, no invoice, payment, BV, return or franchise sale)',
  access: ROLES.SUPER,
  query: z.object({ reason: z.string().trim().min(5, 'Write why the order is deleted (at least 5 characters)').max(300) }),
  handler: async ({ params, query, req }) => deleteOrder(params.id, req, { by: 'ADMIN', reason: query.reason }),
});

export const returns = createModule('/admin/returns', 'Admin · Returns');

returns.get('/', {
  summary: 'Return / buy-back requests',
  access: ROLES.STAFF,
  query: PageQuery.extend({ status: z.enum(['REQUESTED', 'APPROVED', 'REJECTED', 'REFUNDED']).optional() }),
  handler: async ({ query }) => {
    const where = { status: query.status };
    const [items, total] = await Promise.all([
      prisma.returnRequest.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (query.page - 1) * query.pageSize, take: query.pageSize, include: { order: { include: { member: { select: { distributorCode: true, fullName: true } }, payments: { where: { status: { in: ['SUCCESS', 'REFUNDED'] } }, select: { gateway: true, amount: true } } } } } }),
      prisma.returnRequest.count({ where }),
    ]);
    const out = await Promise.all(items.map(async (r) => ({
      ...r,
      paidOnline: r.order.payments.some((p) => ONLINE_GATEWAYS.includes(p.gateway)),
      paidBy: r.order.payments.map((p) => p.gateway),
      creditNote: r.status === 'REFUNDED' ? (await creditNoteFor(r.id))?.creditNoteNo ?? null : null,
    })));
    return { items: out, total, page: query.page, pageSize: query.pageSize };
  },
});

returns.post('/:id/decision', {
  summary: 'Approve (refund + reverse BV) or reject a return',
  access: ROLES.OPS,
  body: z.object({ approve: z.boolean(), refundTo: z.enum(['ORIGINAL', 'BILLING']).default('ORIGINAL').openapi({ description: 'Online (card / UPI) payments: ORIGINAL = refund through the gateway after a 2nd approval; BILLING = to the Billing wallet' }) }),
  handler: async ({ params, body, req, user }) => {
    if (body.approve) await approveReturn(params.id, user.id, body.refundTo);
    else await prisma.returnRequest.update({ where: { id: params.id }, data: { status: 'REJECTED' } });
    await audit(req, body.approve ? 'RETURN.APPROVE' : 'RETURN.REJECT', 'ReturnRequest', params.id, undefined, body.approve ? { refundTo: body.refundTo } : undefined);
    return { ok: true };
  },
});

returns.get('/:id/credit-note', {
  summary: 'Credit note of an approved return (HTML, printable)',
  access: ROLES.STAFF,
  raw: true,
  handler: async ({ params, res }) => res.type('html').send(await renderCreditNote(params.id)),
});

orders.post('/auto-cancel', {
  summary: 'Run the daily "cancel unpaid orders" job now (Plan settings → orders.autoCancelUnpaidDays; 0 = never)',
  access: ROLES.SUPER,
  handler: async ({ req }) => {
    const r = await autoCancelUnpaid();
    await audit(req, 'ORDER.AUTO_CANCEL_RUN', 'Order', '-', undefined, { days: r.days, count: r.cancelled.length });
    return r;
  },
});
