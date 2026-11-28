import { z } from 'zod';
import { findState, GSTIN_RE, stateFromGstin } from '../../lib/gst';
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { createModule, PageQuery } from '../../lib/openapi';
import { ROLES } from '../../lib/auth';
import { badRequest, notFound } from '../../lib/http';
import { audit } from '../../lib/audit';
import { getSettings, DEFAULT_SETTINGS } from '../../lib/settings';
import { decrypt } from '../../lib/crypto';
import { approveClosing, deleteClosing, postClosing, runClosing } from '../../engine/closing';
import { propagatePending } from '../../engine/bv';
import { creditWallet } from '../../services/wallet';
import { decideWithdrawal, renderPayoutSlip } from '../../services/withdrawal';
import type { TicketMessage } from '../tickets';

/* ======================= CLOSINGS ======================= */
export const closings = createModule('/admin/closings', 'Admin · Closings');

closings.get('/', {
  summary: 'Closing runs',
  access: ROLES.REPORTS,
  query: PageQuery,
  handler: async ({ query }) => {
    const [items, total] = await Promise.all([
      prisma.closing.findMany({ orderBy: { periodStart: 'desc' }, skip: (query.page - 1) * query.pageSize, take: query.pageSize, include: { _count: { select: { lines: true } } } }),
      prisma.closing.count(),
    ]);
    const ids = [...new Set(items.flatMap((c) => [c.runBy, c.approvedBy]).filter(Boolean))] as string[];
    const people = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, email: true } });
    const name = (id: string | null) => people.find((p) => p.id === id)?.email ?? id;
    return { items: items.map((c) => ({ ...c, runByName: name(c.runBy), approvedByName: name(c.approvedBy) })), total, page: query.page, pageSize: query.pageSize };
  },
});

closings.post('/run', {
  summary: 'Calculate a closing (preview). Default period = today in IST.',
  access: ROLES.FINANCE.concat(['ADMIN_OPS']),
  body: z.object({ periodStart: z.coerce.date().optional(), periodEnd: z.coerce.date().optional() }),
  handler: async ({ body, user, req }) => {
    const istMidnight = new Date(Date.now() - ((Date.now() + 330 * 60_000) % 86_400_000));
    const start = body.periodStart ?? istMidnight;
    const end = body.periodEnd ?? new Date(start.getTime() + 86_400_000);
    const c = await runClosing(start, end, user.id);
    await audit(req, 'CLOSING.RUN', 'Closing', c.id, undefined, { periodStart: start, periodEnd: end, totalPayout: c.totalPayout });
    return c;
  },
});

closings.get('/:id', {
  summary: 'Closing with its lines (preview or posted)',
  access: ROLES.REPORTS,
  query: PageQuery.extend({ type: z.string().optional() }),
  handler: async ({ params, query }) => {
    const c = await prisma.closing.findUnique({ where: { id: params.id } });
    if (!c) throw notFound('Closing');
    const where: Prisma.ClosingLineWhereInput = { closingId: c.id, incomeType: (query.type as never) || undefined };
    const [lines, total, byType] = await Promise.all([
      prisma.closingLine.findMany({ where, orderBy: { amount: 'desc' }, skip: (query.page - 1) * query.pageSize, take: query.pageSize, include: { member: { select: { distributorCode: true, fullName: true, packageTier: true } } } }),
      prisma.closingLine.count({ where }),
      prisma.closingLine.groupBy({ by: ['incomeType'], where: { closingId: c.id }, _sum: { amount: true, pairs: true, flushed: true }, _count: true }),
    ]);
    // daily royalty days this closing pays (one summary per IST day)
    const royaltyDays = (await prisma.pendingAction.findMany({ where: { action: 'ROYALTY_DAY', entityId: c.id }, select: { payload: true } }))
      .map((r) => r.payload).sort((a, b) => String((a as { day: string }).day).localeCompare(String((b as { day: string }).day)));
    return { closing: c, byType, royaltyDays, lines: { items: lines, total, page: query.page, pageSize: query.pageSize } };
  },
});

closings.post('/:id/approve', {
  summary: 'Approve a previewed closing (must be a different person from who ran it)',
  access: ROLES.FINANCE,
  handler: async ({ params, user, req }) => {
    const c = await approveClosing(params.id, user.id);
    await audit(req, 'CLOSING.APPROVE', 'Closing', c.id);
    return c;
  },
});

closings.post('/:id/post', {
  summary: 'Post an approved closing: credit wallets, update carry & caps, award ranks',
  access: ROLES.FINANCE,
  handler: async ({ params, req }) => {
    const c = await postClosing(params.id);
    await audit(req, 'CLOSING.POST', 'Closing', params.id, undefined, { totalPayout: c?.totalPayout });
    return c;
  },
});

closings.delete('/:id', {
  summary: 'Delete a closing that is not yet posted (to re-run it)',
  access: ROLES.FINANCE.concat(['ADMIN_OPS']),
  handler: async ({ params, req }) => {
    const r = await deleteClosing(params.id);
    await audit(req, 'CLOSING.DELETE', 'Closing', params.id);
    return r;
  },
});

closings.post('/propagate', {
  summary: 'Push any pending BV up the tree now (normally done by the worker)',
  access: ROLES.FINANCE.concat(['ADMIN_OPS']),
  handler: async () => ({ processed: await propagatePending() }),
});

/* ======================= WITHDRAWALS ======================= */
export const withdrawals = createModule('/admin/withdrawals', 'Admin · Withdrawals');

const WStatus = z.enum(['REQUESTED', 'APPROVED', 'PAID', 'REJECTED', 'CANCELLED']);
const IST_MS = 330 * 60_000;

withdrawals.get('/', {
  summary: 'Withdrawal requests: filters (status, IST date range, distributor), totals, ?format=csv',
  access: ROLES.FINANCE,
  raw: true,
  query: PageQuery.extend({
    status: WStatus.optional(),
    q: z.string().trim().optional().openapi({ description: 'Distributor ID, name or UTR' }),
    from: z.coerce.date().optional().openapi({ description: 'Requested from (IST day)' }),
    to: z.coerce.date().optional().openapi({ description: 'Requested to (IST day)' }),
    format: z.enum(['json', 'csv']).default('json'),
  }),
  handler: async ({ query, res, user }) => {
    if (query.from && query.to && query.to < query.from) throw badRequest('"To" date must be on or after the "From" date');
    const created: Prisma.DateTimeFilter = {};
    if (query.from) created.gte = new Date(query.from.getTime() - IST_MS);
    if (query.to) created.lt = new Date(query.to.getTime() - IST_MS + 86_400_000);
    const where: Prisma.WithdrawalWhereInput = {
      status: query.status,
      ...(query.from || query.to ? { createdAt: created } : {}),
      ...(query.q ? { OR: [
        { utr: { contains: query.q.replace(/\s+/g, ''), mode: 'insensitive' } },
        { wallet: { member: { OR: [{ distributorCode: { contains: query.q, mode: 'insensitive' } }, { fullName: { contains: query.q, mode: 'insensitive' } }] } } },
      ] } : {}),
    };
    const csv = query.format === 'csv';
    const include = { wallet: { include: { member: { select: { distributorCode: true, fullName: true, kycStatus: true, bank: { select: { accountLast4: true, ifsc: true, bankName: true, verified: true } } } } } } } as const;
    const [items, total, sums, byStatus] = await Promise.all([
      prisma.withdrawal.findMany({ where, orderBy: { createdAt: query.status === 'REQUESTED' || query.status === 'APPROVED' ? 'asc' : 'desc' }, skip: csv ? 0 : (query.page - 1) * query.pageSize, take: csv ? 50_000 : query.pageSize, include }),
      prisma.withdrawal.count({ where }),
      prisma.withdrawal.aggregate({ where, _sum: { gross: true, tds: true, adminCharge: true, net: true } }),
      prisma.withdrawal.groupBy({ by: ['status'], where: { ...where, status: undefined }, _sum: { net: true }, _count: true }),
    ]);
    const staffIds = [...new Set(items.flatMap((w) => [w.approvedBy, w.paidBy]).filter(Boolean))] as string[];
    const staff = await prisma.user.findMany({ where: { id: { in: staffIds } }, select: { id: true, email: true, mobile: true } });
    const who = (id: string | null) => (id ? staff.find((u) => u.id === id)?.email ?? staff.find((u) => u.id === id)?.mobile ?? id : null);
    const rows = items.map(({ wallet, ...w }) => ({ ...w, member: wallet.member, approvedByName: who(w.approvedBy), paidByName: who(w.paidBy), mineApproved: w.approvedBy === user.id }));

    if (csv) {
      const ist = (d: Date | null) => (d ? new Date(d.getTime() + IST_MS).toISOString().replace('T', ' ').slice(0, 16) : '');
      const head = ['Requested (IST)', 'Distributor ID', 'Name', 'Gross', 'TDS', 'Admin charge', 'Net', 'Status', 'UTR', 'Paid on (IST)', 'Bank', 'A/c last 4', 'IFSC', 'Approved by', 'Paid by', 'Reject reason'];
      const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const lines = rows.map((r) => [ist(r.createdAt), r.member.distributorCode, r.member.fullName, r.gross, r.tds, r.adminCharge, r.net, r.status, r.utr, ist(r.paidAt), r.member.bank?.bankName, r.member.bank?.accountLast4, r.member.bank?.ifsc, r.approvedByName, r.paidByName, r.rejectReason].map(esc).join(','));
      lines.push(['TOTAL', '', '', sums._sum.gross ?? 0, sums._sum.tds ?? 0, sums._sum.adminCharge ?? 0, sums._sum.net ?? 0].map(esc).join(','));
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="withdrawals-${(query.status ?? 'all').toLowerCase()}-${new Date().toISOString().slice(0, 10)}.csv"`);
      res.send('﻿' + [head.map(esc).join(','), ...lines].join('\n'));
      return;
    }
    const { values } = await getSettings();
    res.json({
      data: {
        items: rows, total, page: query.page, pageSize: query.pageSize,
        totals: { gross: Number(sums._sum.gross ?? 0), tds: Number(sums._sum.tds ?? 0), adminCharge: Number(sums._sum.adminCharge ?? 0), net: Number(sums._sum.net ?? 0) },
        summary: byStatus, counts: Object.fromEntries(WStatus.options.map((st) => [st, byStatus.find((b) => b.status === st)?._count ?? 0])),
        makerChecker: values.makerChecker,
      },
    });
  },
});

withdrawals.post('/:id/decision', {
  summary: 'Approve, reject (reason required, refund to income wallet) or mark paid with a unique bank UTR',
  access: ROLES.FINANCE,
  body: z.object({ action: z.enum(['APPROVE', 'REJECT', 'PAID']), utr: z.string().optional(), reason: z.string().optional() }),
  handler: ({ params, body, user, req }) => decideWithdrawal(params.id, user, body, req),
});

withdrawals.get('/:id/slip', {
  summary: 'Payout slip of a PAID withdrawal (printable HTML)',
  access: ROLES.FINANCE,
  raw: true,
  handler: async ({ params, res }) => { res.type('html').send(await renderPayoutSlip(params.id)); },
});

withdrawals.get('/bank-file', {
  summary: 'CSV bank upload file for all APPROVED withdrawals',
  access: ROLES.FINANCE,
  raw: true,
  handler: async ({ res, req }) => {
    const list = await prisma.withdrawal.findMany({ where: { status: 'APPROVED' }, include: { wallet: { include: { member: { include: { bank: true } } } } } });
    const rows = [['WithdrawalId', 'DistributorID', 'Name', 'AccountHolder', 'AccountNumber', 'IFSC', 'NetAmount']];
    for (const w of list) {
      const m = w.wallet.member;
      rows.push([w.id, m.distributorCode, m.fullName, m.bank?.holderName ?? '', m.bank ? decrypt(m.bank.accountNoEnc) : '', m.bank?.ifsc ?? '', w.net.toString()]);
    }
    await audit(req, 'WITHDRAWAL.BANK_FILE', 'Withdrawal', 'bulk', undefined, { count: list.length });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="bank-file-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n'));
  },
});

/* ======================= PLAN SETTINGS ======================= */
export const settings = createModule('/admin/settings', 'Admin · Plan settings');

settings.get('/current', { summary: 'Plan settings in force', access: ROLES.STAFF, handler: () => getSettings() });

settings.get('/history', {
  summary: 'All versions',
  access: ROLES.STAFF,
  handler: () => prisma.planSetting.findMany({ orderBy: { version: 'desc' } }),
});

settings.post('/', {
  summary: 'Save a NEW version of the plan settings (old versions are kept)',
  access: ROLES.SUPER,
  body: z.object({ values: z.record(z.any()), effectiveFrom: z.coerce.date().optional() }),
  handler: async ({ body, user, req }) => {
    const merged = { ...DEFAULT_SETTINGS, ...(body.values as object) } as typeof DEFAULT_SETTINGS;
    // Daily royalty: when it is switched on without a start date, start from today (IST) so old days are never paid by surprise
    if (merged.features?.royaltyCto && !merged.royalty?.startDate) {
      merged.royalty = { ...DEFAULT_SETTINGS.royalty, ...merged.royalty, startDate: new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10) };
    }
    // company details printed on GST invoices
    const co = (merged as { company?: { gstin?: string; state?: string } }).company;
    if (co?.gstin && !GSTIN_RE.test(co.gstin.trim().toUpperCase())) throw badRequest('Company GSTIN is not valid (15 characters, e.g. 09ABCDE1234F1Z5)');
    if (co?.gstin) co.gstin = co.gstin.trim().toUpperCase();
    if (co?.state && !findState(co.state)) throw badRequest(`Company state "${co.state}" is not an Indian state / UT name`);
    if (co?.state && co.gstin && stateFromGstin(co.gstin)?.code !== findState(co.state)?.code) throw badRequest('The company state does not match the first 2 digits of the GSTIN');
    const days = Number((merged as { orders?: { autoCancelUnpaidDays?: number } }).orders?.autoCancelUnpaidDays ?? 0);
    if (!Number.isInteger(days) || days < 0 || days > 365) throw badRequest('“Cancel unpaid orders after” must be 0–365 days');
    const bfo = (merged as { orders?: { buyForOthers?: string } }).orders?.buyForOthers;
    if (bfo && !['ANY', 'DOWNLINE', 'OFF'].includes(bfo)) throw badRequest('“Shop for other members” must be ANY, DOWNLINE or OFF');
    const last = await prisma.planSetting.findFirst({ orderBy: { version: 'desc' } });
    const row = await prisma.planSetting.create({
      data: { version: (last?.version ?? 0) + 1, values: merged as Prisma.InputJsonValue, effectiveFrom: body.effectiveFrom ?? new Date(), createdBy: user.id },
    });
    await audit(req, 'SETTINGS.NEW_VERSION', 'PlanSetting', String(row.version), last?.values, merged);
    return row;
  },
});

/* ======================= REPORTS ======================= */
export const reports = createModule('/admin/reports', 'Admin · Reports');

const toCsv = (rows: Record<string, unknown>[]) => {
  if (!rows.length) return 'no data';
  const cols = Object.keys(rows[0]);
  return [cols.join(','), ...rows.map((r) => cols.map((c) => `"${String(r[c] ?? '').replace(/"/g, '""')}"`).join(','))].join('\n');
};

reports.get('/:type', {
  summary: 'Reports: joinings | sales | payouts | top-earners | tds | income-disclosure. Add ?format=csv to download.',
  access: ROLES.REPORTS,
  raw: true,
  query: z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional(), format: z.enum(['json', 'csv']).default('json') }),
  handler: async ({ params, query, res }) => {
    const from = query.from ?? new Date(Date.now() - 30 * 86_400_000);
    const to = query.to ?? new Date(Date.now() + 86_400_000);
    let rows: Record<string, unknown>[] = [];
    switch (params.type) {
      case 'joinings':
        rows = (await prisma.member.findMany({ where: { createdAt: { gte: from, lt: to } }, orderBy: { createdAt: 'desc' }, include: { sponsor: { select: { distributorCode: true } }, user: { select: { mobile: true } } } })).map((m) => ({
          date: m.createdAt.toISOString().slice(0, 10), code: m.distributorCode, name: m.fullName, mobile: m.user.mobile, sponsor: m.sponsor?.distributorCode, side: m.side, tier: m.packageTier, status: m.status,
        }));
        break;
      case 'sales':
        rows = (await prisma.order.findMany({ where: { paidAt: { gte: from, lt: to } }, orderBy: { paidAt: 'desc' }, include: { member: { select: { distributorCode: true } } } })).map((o) => ({
          date: o.paidAt?.toISOString().slice(0, 10), invoice: o.invoiceNo, order: o.orderNo, member: o.member?.distributorCode, type: o.type, status: o.status, taxable: o.subTotal, gst: o.gstTotal, total: o.grandTotal, bv: o.bvTotal,
        }));
        break;
      case 'payouts':
        rows = (await prisma.$queryRaw<Record<string, unknown>[]>`
          SELECT to_char(c."periodStart" + interval '330 minutes','YYYY-MM-DD') AS date, m."distributorCode" AS member, m."fullName" AS name, l."incomeType"::text AS type, l."pairs", l."flushed", l."amount"
          FROM "ClosingLine" l JOIN "Closing" c ON c."id" = l."closingId" JOIN "Member" m ON m."id" = l."memberId"
          WHERE c."status" = 'POSTED' AND c."periodStart" >= ${from} AND c."periodStart" < ${to} ORDER BY c."periodStart" DESC, l."amount" DESC`);
        break;
      case 'top-earners':
        rows = await prisma.$queryRaw<Record<string, unknown>[]>`
          SELECT m."distributorCode" AS member, m."fullName" AS name, m."packageTier"::text AS tier, SUM(t."amount") AS income
          FROM "WalletTxn" t JOIN "Member" m ON m."id" = t."memberId"
          WHERE t."type" = 'CREDIT' AND t."incomeType" IS NOT NULL AND t."createdAt" >= ${from} AND t."createdAt" < ${to}
          GROUP BY 1, 2, 3 ORDER BY income DESC LIMIT 100`;
        break;
      case 'tds':
        rows = (await prisma.withdrawal.findMany({ where: { createdAt: { gte: from, lt: to }, status: { in: ['APPROVED', 'PAID'] } }, include: { wallet: { include: { member: { select: { distributorCode: true, fullName: true } } } } } })).map((w) => ({
          date: w.createdAt.toISOString().slice(0, 10), member: w.wallet.member.distributorCode, name: w.wallet.member.fullName, gross: w.gross, tds: w.tds, adminCharge: w.adminCharge, net: w.net, status: w.status, utr: w.utr,
        }));
        break;
      case 'income-disclosure': {
        // realistic earnings statement: distribution of income across ACTIVE distributors
        const r = await prisma.$queryRaw<Record<string, unknown>[]>`
          WITH inc AS (
            SELECT m."id", COALESCE(SUM(t."amount") FILTER (WHERE t."type" = 'CREDIT' AND t."incomeType" IS NOT NULL AND t."createdAt" >= ${from} AND t."createdAt" < ${to}), 0) AS income
            FROM "Member" m LEFT JOIN "WalletTxn" t ON t."memberId" = m."id" WHERE m."status" = 'ACTIVE' GROUP BY m."id")
          SELECT CASE WHEN income = 0 THEN '₹0' WHEN income < 1000 THEN '₹1 – 999' WHEN income < 10000 THEN '₹1,000 – 9,999'
                      WHEN income < 100000 THEN '₹10,000 – 99,999' ELSE '₹1,00,000+' END AS band,
                 COUNT(*) AS distributors, ROUND(100.0 * COUNT(*) / NULLIF(SUM(COUNT(*)) OVER (), 0), 1) AS percent, ROUND(AVG(income), 2) AS average_income
          FROM inc GROUP BY 1 ORDER BY MIN(income)`;
        rows = r;
        break;
      }
      default:
        throw notFound('Report');
    }
    rows = JSON.parse(JSON.stringify(rows, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)));
    if (query.format === 'csv') {
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="${params.type}-report.csv"`);
      res.send(toCsv(rows));
    } else res.json({ data: { type: params.type, from, to, rows } });
  },
});

/* ======================= SUPPORT ======================= */
export const tickets = createModule('/admin/tickets', 'Admin · Support');

tickets.get('/', {
  summary: 'All tickets',
  access: ROLES.SUPPORT,
  query: PageQuery.extend({ status: z.enum(['OPEN', 'IN_PROGRESS', 'ESCALATED', 'RESOLVED', 'CLOSED']).optional() }),
  handler: async ({ query }) => {
    const where = { status: query.status };
    const [items, total] = await Promise.all([
      prisma.ticket.findMany({ where, orderBy: [{ slaDueAt: 'asc' }], skip: (query.page - 1) * query.pageSize, take: query.pageSize, include: { member: { select: { distributorCode: true, fullName: true } } } }),
      prisma.ticket.count({ where }),
    ]);
    return { items: items.map((t) => ({ ...t, lastMessage: (t.messages as unknown as TicketMessage[]).at(-1) ?? null, overdue: !!t.slaDueAt && t.slaDueAt < new Date() && !['RESOLVED', 'CLOSED'].includes(t.status) })), total, page: query.page, pageSize: query.pageSize };
  },
});
