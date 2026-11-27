import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { createModule, PageQuery } from '../../lib/openapi';
import { ROLES } from '../../lib/auth';
import { badRequest } from '../../lib/http';
import { getSettings } from '../../lib/settings';
import { approveFund, describeFunds, fundProofPath, fundUpload, raiseFundForMember, rejectFund, renderFundReceipt, verifyFund } from '../../services/fund';

/* ======================= ADMIN · FUND REQUESTS (two approvals) ======================= */
export const fundRequests = createModule('/admin/fund-requests', 'Admin · Fund requests');

const Status = z.enum(['SUBMITTED', 'FINANCE_VERIFIED', 'APPROVED', 'REJECTED', 'CANCELLED']);
const IST = 330 * 60_000;

fundRequests.get('/', {
  summary: 'Fund requests (tabs: SUBMITTED = waiting for Finance, FINANCE_VERIFIED = waiting for Super Admin). ?format=csv downloads.',
  access: ROLES.FINANCE,
  raw: true,
  query: PageQuery.extend({
    status: Status.optional(),
    q: z.string().trim().optional().openapi({ description: 'Distributor ID, name or UTR' }),
    memberId: z.string().optional(),
    from: z.coerce.date().optional().openapi({ description: 'Submitted from (IST day, YYYY-MM-DD)' }),
    to: z.coerce.date().optional().openapi({ description: 'Submitted to (IST day, YYYY-MM-DD)' }),
    format: z.enum(['json', 'csv']).default('json'),
  }),
  handler: async ({ query, res, user }) => {
    if (query.from && query.to && query.to < query.from) throw badRequest('"To" date must be on or after the "From" date');
    const created: Prisma.DateTimeFilter = {};
    if (query.from) created.gte = new Date(query.from.getTime() - IST);
    if (query.to) created.lt = new Date(query.to.getTime() - IST + 86_400_000);
    const where: Prisma.FundRequestWhereInput = {
      status: query.status, memberId: query.memberId,
      ...(query.from || query.to ? { createdAt: created } : {}),
      ...(query.q ? { OR: [
        { utr: { contains: query.q.replace(/\s+/g, ''), mode: 'insensitive' } },
        { wallet: { member: { OR: [{ distributorCode: { contains: query.q, mode: 'insensitive' } }, { fullName: { contains: query.q, mode: 'insensitive' } }] } } },
      ] } : {}),
    };
    const csv = query.format === 'csv';
    const base = { ...where, status: undefined };
    const [items, total, counts, sums] = await Promise.all([
      prisma.fundRequest.findMany({ where, orderBy: { createdAt: query.status === 'SUBMITTED' || query.status === 'FINANCE_VERIFIED' ? 'asc' : 'desc' }, skip: csv ? 0 : (query.page - 1) * query.pageSize, take: csv ? 50_000 : query.pageSize }),
      prisma.fundRequest.count({ where }),
      prisma.fundRequest.groupBy({ by: ['status'], where: base, _count: true, _sum: { amount: true } }),
      prisma.fundRequest.aggregate({ where, _sum: { amount: true } }),
    ]);
    const rows = await describeFunds(items);
    if (csv) {
      const ist = (d: Date | null) => (d ? new Date(d.getTime() + IST).toISOString().replace('T', ' ').slice(0, 16) : '');
      const cols: [string, (r: (typeof rows)[number]) => unknown][] = [
        ['Submitted (IST)', (r) => ist(r.createdAt)], ['Distributor ID', (r) => r.member.code], ['Name', (r) => r.member.name], ['Amount', (r) => r.amount.toFixed(2)],
        ['Method', (r) => r.method], ['UTR', (r) => r.utr], ['Paid on', (r) => r.paidOn], ['Status', (r) => r.status], ['Receipt no.', (r) => r.receiptNo],
        ['Verified by', (r) => r.financeByName], ['Verified at (IST)', (r) => ist(r.financeAt)], ['Approved by', (r) => r.approvedByName], ['Approved at (IST)', (r) => ist(r.approvedAt)],
        ['Rejected by', (r) => r.rejectedByName], ['Reject reason', (r) => r.rejectReason], ['Member note', (r) => r.note],
      ];
      const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="fund-requests-${(query.status ?? 'all').toLowerCase()}-${new Date().toISOString().slice(0, 10)}.csv"`);
      res.send('﻿' + [cols.map((c) => c[0]).join(','), ...rows.map((r) => cols.map((c) => esc(c[1](r))).join(','))].join('\n'));
      return;
    }
    const { values } = await getSettings();
    res.json({
      data: {
        items: rows, total, page: query.page, pageSize: query.pageSize, totalAmount: Number(sums._sum.amount ?? 0),
        counts: Object.fromEntries(Status.options.map((s) => [s, counts.find((c) => c.status === s)?._count ?? 0])),
        amounts: Object.fromEntries(Status.options.map((s) => [s, Number(counts.find((c) => c.status === s)?._sum.amount ?? 0)])),
        makerChecker: values.makerChecker, role: user.role, me: user.id,
      },
    });
  },
});

fundRequests.post('/', {
  summary: 'Admin raises a fund request FOR a distributor (cash at office, unreported bank credit). Finance-raised = step 1 done.',
  access: ROLES.FINANCE,
  use: [fundUpload.single('file')],
  multipart: {
    memberCode: z.string().openapi({ description: 'Distributor ID, e.g. NW100849' }),
    amount: z.string(), method: z.enum(['UPI', 'NEFT', 'IMPS', 'RTGS', 'CASH_DEPOSIT']), utr: z.string(), paidOn: z.string(),
    note: z.string().optional(), approveNow: z.string().optional().openapi({ description: '"true" = Super Admin approves at once (only when maker-checker is off)' }),
    file: z.string().optional().openapi({ type: 'string', format: 'binary', description: 'Optional proof (JPG / PNG / PDF, max 5 MB)' }),
  },
  handler: async ({ user, req }) => {
    const parsed = z.object({
      memberCode: z.string().trim().min(3, 'Enter the distributor ID'),
      amount: z.coerce.number({ invalid_type_error: 'Enter the amount' }),
      method: z.enum(['UPI', 'NEFT', 'IMPS', 'RTGS', 'CASH_DEPOSIT']),
      utr: z.string().trim().min(1, 'Enter the UTR / receipt number'),
      paidOn: z.coerce.date({ invalid_type_error: 'Enter the payment date' }),
      note: z.string().trim().max(300).optional(),
      approveNow: z.enum(['true', 'false']).optional().transform((v) => v === 'true'),
    }).safeParse(req.body);
    if (!parsed.success) {
      if (req.file) await import('fs').then((fs) => fs.promises.unlink(req.file!.path).catch(() => undefined));
      throw badRequest(parsed.error.issues[0]?.message ?? 'Check the form');
    }
    return raiseFundForMember(parsed.data.memberCode, parsed.data, req.file, user, req);
  },
});

fundRequests.post('/:id/verify', {
  summary: 'Step 1 (Finance / Super Admin): the money is in the company bank account',
  access: ROLES.FINANCE,
  handler: ({ params, user, req }) => verifyFund(params.id, user, req),
});

fundRequests.post('/:id/approve', {
  summary: 'Step 2 (a different admin than step 1; the Super Admin must be one of the two): add the money to the Billing wallet and issue the Fund Receipt',
  access: ROLES.FINANCE,
  handler: ({ params, user, req }) => approveFund(params.id, user, req),
});

fundRequests.post('/:id/reject', {
  summary: 'Reject at step 1 (Finance / Super Admin) or step 2 (same rule as approve). The wallet is not touched.',
  access: ROLES.FINANCE,
  body: z.object({ reason: z.string().trim().min(5, 'Write why it is rejected (at least 5 characters)').max(300) }),
  handler: ({ params, body, user, req }) => rejectFund(params.id, user, body.reason, req),
});

fundRequests.get('/:id/proof', {
  summary: 'Payment proof uploaded by the member',
  access: ROLES.FINANCE,
  raw: true,
  handler: async ({ params, res }) => res.sendFile(await fundProofPath(params.id)),
});

fundRequests.get('/:id/receipt', {
  summary: 'Fund Receipt (printable HTML) of an approved request',
  access: ROLES.FINANCE,
  raw: true,
  handler: async ({ params, res }) => { res.type('html').send(await renderFundReceipt(params.id)); },
});
