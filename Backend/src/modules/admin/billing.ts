import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { createModule } from '../../lib/openapi';
import { ROLES } from '../../lib/auth';
import { badRequest } from '../../lib/http';
import { createOfficeBill, memberForBilling, OFFICE_MODES, quoteBill, gatewayOf, type OfficeMode } from '../../services/officeBilling';
import { renderReceipt } from '../../services/invoice';

/** Admin → Finance → Billing counter (Super Admin + Finance) */
export const billing = createModule('/admin/billing', 'Admin · Billing counter');
const ACCESS = ROLES.FINANCE;

const Items = z.array(z.object({ productId: z.number().int(), qty: z.number().int().min(1).max(999) })).max(50).optional();
const BillBase = z.object({
  distributorCode: z.string().trim().min(3).max(20),
  type: z.enum(['JOINING', 'UPGRADE', 'REPURCHASE', 'RETAIL']),
  items: Items,
  packageCode: z.string().optional(),
  deliveryState: z.string().max(60).optional(),
});
export const PaymentBody = z.object({
  mode: z.enum(OFFICE_MODES),
  reference: z.string().trim().max(40).optional(),
  paidOn: z.string().optional(),
  bank: z.string().trim().max(60).optional(),
  note: z.string().trim().max(200).optional(),
});

billing.get('/member/:code', {
  summary: 'Distributor details for billing: status, package, Billing wallet, KYC, state, and the bill types allowed',
  access: ACCESS,
  handler: ({ params }) => memberForBilling(params.code),
});

billing.post('/quote', {
  summary: 'Totals of a bill before it is created (taxable, GST per rate, grand total, BV, stock warnings)',
  access: ACCESS,
  body: BillBase,
  handler: ({ body }) => quoteBill(body),
});

billing.post('/bills', {
  summary: 'Create and pay an office bill in one step (company stock). The same billKey twice returns the first bill.',
  access: ACCESS,
  body: BillBase.extend({
    billKey: z.string().uuid(),
    payment: PaymentBody,
    delivery: z.object({ mode: z.enum(['COUNTER', 'COURIER']), address: z.object({ name: z.string().max(80), phone: z.string().max(20), line1: z.string().max(200), city: z.string().max(60), state: z.string().max(60), pincode: z.string().max(10) }).partial().optional() }),
    buyerGstin: z.string().trim().max(15).optional(),
  }),
  handler: async ({ body, user, req }) => createOfficeBill(body, { id: user.id, name: user.name }, req),
});

const istStart = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - 330 * 60_000);
const istDay = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
const csvCell = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
const MODE_LABEL: Record<string, string> = { CASH: 'Cash', UPI: 'UPI', CARD: 'Card', BANK: 'Bank transfer', CHEQUE: 'Cheque', BILLING_WALLET: 'Billing wallet' };

billing.get('/bills', {
  summary: 'Office bills (counter bills + orders marked paid at the office) with filters, day totals by payment mode, CSV',
  access: ACCESS,
  raw: true,
  query: z.object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    mode: z.enum(OFFICE_MODES).optional(),
    staff: z.string().optional(),
    q: z.string().trim().optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(25),
    format: z.enum(['json', 'csv']).default('json'),
  }),
  handler: async ({ query, res }) => {
    if (query.from && query.to && query.to < query.from) throw badRequest('"To" must be on or after "From"');
    const and: Prisma.PaymentWhereInput[] = [{ raw: { path: ['source'], equals: 'OFFICE' } }, { status: { in: ['SUCCESS', 'REFUNDED'] } }];
    if (query.from || query.to) and.push({ createdAt: { gte: query.from ? istStart(query.from) : undefined, lt: query.to ? new Date(istStart(query.to).getTime() + 86_400_000) : undefined } });
    if (query.mode) and.push({ gateway: gatewayOf(query.mode as OfficeMode) });
    if (query.staff) and.push({ raw: { path: ['billedBy'], equals: query.staff } });
    if (query.q) {
      const q = query.q;
      and.push({ order: { OR: [{ orderNo: { contains: q, mode: 'insensitive' } }, { invoiceNo: { contains: q, mode: 'insensitive' } }, { member: { distributorCode: { contains: q, mode: 'insensitive' } } }, { member: { fullName: { contains: q, mode: 'insensitive' } } }] } });
    }
    const where = { AND: and };
    const csv = query.format === 'csv';
    const [rows, total, all] = await Promise.all([
      prisma.payment.findMany({
        where, orderBy: { createdAt: 'desc' }, skip: csv ? 0 : (query.page - 1) * query.pageSize, take: csv ? 50_000 : query.pageSize,
        include: { order: { select: { id: true, orderNo: true, invoiceNo: true, type: true, status: true, grandTotal: true, bvTotal: true, member: { select: { distributorCode: true, fullName: true } } } } },
      }),
      prisma.payment.count({ where }),
      prisma.payment.findMany({ where, select: { amount: true, createdAt: true, raw: true, status: true } }),
    ]);
    const items = rows.map((p) => {
      const raw = (p.raw ?? {}) as Record<string, string>;
      return {
        paymentId: p.id, date: p.createdAt, orderId: p.order.id, orderNo: p.order.orderNo, invoiceNo: p.order.invoiceNo, type: p.order.type, status: p.order.status, paymentStatus: p.status,
        code: p.order.member?.distributorCode, name: p.order.member?.fullName, total: p.amount, bv: p.order.bvTotal,
        mode: raw.mode, modeLabel: MODE_LABEL[raw.mode] ?? raw.mode, reference: raw.reference ?? null, paidOn: raw.paidOn ?? null, bank: raw.bank ?? null, note: raw.note ?? null,
        billedBy: raw.billedBy, billedByName: raw.billedByName, kind: raw.kind === 'MARK_PAID' ? 'Marked paid' : 'Counter bill', delivery: raw.delivery ?? null,
      };
    });
    // day totals by payment mode (cash drawer check); refunded bills are listed separately
    const dayMap = new Map<string, { day: string; mode: string; modeLabel: string; count: number; amount: Prisma.Decimal; refunded: Prisma.Decimal }>();
    for (const p of all) {
      const raw = (p.raw ?? {}) as Record<string, string>;
      const k = `${istDay(p.createdAt)}|${raw.mode}`;
      const r = dayMap.get(k) ?? { day: istDay(p.createdAt), mode: raw.mode, modeLabel: MODE_LABEL[raw.mode] ?? raw.mode, count: 0, amount: new Prisma.Decimal(0), refunded: new Prisma.Decimal(0) };
      r.count++;
      r.amount = r.amount.add(p.amount);
      if (p.status === 'REFUNDED') r.refunded = r.refunded.add(p.amount);
      dayMap.set(k, r);
    }
    const dayTotals = [...dayMap.values()].sort((a, b) => (a.day === b.day ? a.mode.localeCompare(b.mode) : b.day.localeCompare(a.day)));
    const grand = all.reduce((a, p) => a.add(p.amount), new Prisma.Decimal(0));
    if (csv) {
      const head = ['Date (IST)', 'Invoice', 'Order', 'Distributor ID', 'Name', 'Type', 'Total', 'BV', 'Payment mode', 'Reference', 'Paid on', 'Bank', 'Billed by', 'Kind', 'Order status', 'Note'];
      const body = items.map((r) => [new Date(new Date(r.date).getTime() + 330 * 60_000).toISOString().replace('T', ' ').slice(0, 16), r.invoiceNo, r.orderNo, r.code, r.name, r.type, r.total, r.bv, r.modeLabel, r.reference, r.paidOn, r.bank, r.billedByName, r.kind, r.status, r.note].map(csvCell).join(','));
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="office-bills-${query.from ?? 'start'}-${query.to ?? 'today'}.csv"`);
      res.send('﻿' + [head.join(','), ...body, ['', '', '', '', 'TOTAL', '', grand.toString()].map(csvCell).join(',')].join('\n'));
      return;
    }
    const staffIds = [...new Set(all.map((p) => (p.raw as Record<string, string>)?.billedBy).filter(Boolean))];
    const staff = staffIds.length ? await prisma.user.findMany({ where: { id: { in: staffIds } }, select: { id: true, email: true, mobile: true, role: true } }) : [];
    const names = new Map(all.map((p) => [(p.raw as Record<string, string>)?.billedBy, (p.raw as Record<string, string>)?.billedByName]));
    res.json({ data: { items, total, page: query.page, pageSize: query.pageSize, dayTotals, grandTotal: grand, staff: staff.map((u) => ({ id: u.id, name: names.get(u.id) ?? u.email ?? u.mobile, role: u.role })) } });
  },
});

billing.get('/bills/:orderId/receipt', {
  summary: 'Small receipt (80 mm thermal printer)',
  access: ACCESS,
  raw: true,
  handler: async ({ params, res }) => {
    const o = await prisma.order.findUnique({ where: { id: params.orderId }, select: { invoiceNo: true } });
    if (!o?.invoiceNo) throw badRequest('The receipt is printed after payment');
    res.type('html').send(await renderReceipt(params.orderId));
  },
});
