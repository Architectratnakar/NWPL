import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { createModule, memberOnly, PageQuery } from '../lib/openapi';
import { badRequest } from '../lib/http';
import { getSettings } from '../lib/settings';
import { cancelWithdrawal, renderPayoutSlip, requestWithdrawal } from '../services/withdrawal';
import { audit } from '../lib/audit';
import { renderAdjustmentNote } from '../services/walletAdjust';
import { moveIncomeToBilling, previewIncomeToBilling } from '../services/incomeToBilling';

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
const IncomeTypes = z.enum(['PAIR_MATCHING', 'RANK_BONUS', 'SPECIAL_BONUS', 'RETAIL_PROFIT', 'LEADERSHIP', 'ROYALTY', 'LEVEL_REWARD', 'AUTOPOOL', 'ADJUSTMENT']);

/** Plain-English label for a ledger entry */
const LEDGER_LABEL: Record<string, string> = {
  WITHDRAWAL: 'Withdrawal to bank', WITHDRAWAL_REVERSAL: 'Withdrawal rejected — refund', WITHDRAWAL_REFUND: 'Withdrawal cancelled — refund',
  FUND_ADD: 'Fund added', ORDER_PAY: 'Order paid from Billing wallet', ORDER_REFUND: 'Refund for returned order', BILLING_MOVE: 'Moved to Billing wallet', INCOME_TO_BILLING: 'Income wallet → Billing wallet (for shopping)',
};

const m = createModule('/finance', 'Income & wallet');

m.get('/income', {
  summary: 'My income lines from posted closings, with the calculation breakdown',
  query: PageQuery.extend({ type: IncomeTypes.optional() }),
  handler: async ({ user, query }) => {
    const where: Prisma.ClosingLineWhereInput = { memberId: memberOnly(user), incomeType: query.type, closing: { status: 'POSTED' } };
    const [items, total, sums] = await Promise.all([
      prisma.closingLine.findMany({ where, orderBy: { closing: { periodStart: 'desc' } }, skip: (query.page - 1) * query.pageSize, take: query.pageSize, include: { closing: { select: { periodStart: true, periodEnd: true } } } }),
      prisma.closingLine.count({ where }),
      prisma.closingLine.groupBy({ by: ['incomeType'], where: { memberId: memberOnly(user), closing: { status: 'POSTED' } }, _sum: { amount: true, pairs: true } }),
    ]);
    const summary = sums.map((s) => ({ type: s.incomeType as string, amount: s._sum.amount as Prisma.Decimal | null, pairs: s._sum.pairs }));
    // admin wallet adjustments go to the BILLING wallet: not income, so not in this summary
    return { items, total, page: query.page, pageSize: query.pageSize, summary };
  },
});

m.get('/income-to-billing', {
  summary: 'Preview: move money from my Income wallet to my Billing wallet (admin credits free; earnings with TDS + admin charge)',
  query: z.object({ amount: z.coerce.number().positive().max(10_000_000).optional() }),
  handler: ({ user, query }) => previewIncomeToBilling(memberOnly(user), query.amount),
});

m.post('/income-to-billing', {
  summary: 'Move money from my Income wallet to my Billing wallet, so I can shop / activate / pay orders',
  body: z.object({ amount: z.number().positive().max(10_000_000) }),
  handler: ({ user, body, req }) => moveIncomeToBilling(memberOnly(user), body.amount, req),
});

m.get('/wallet', {
  summary: 'Both wallets (Income = withdrawable, Billing = orders only) and the ledger',
  query: PageQuery.extend({
    type: z.enum(['CREDIT', 'DEBIT']).optional(),
    kind: z.enum(['INCOME', 'BILLING']).optional().openapi({ description: 'Only entries of one wallet' }),
  }),
  handler: async ({ user, query }) => {
    const memberId = memberOnly(user);
    const where = { memberId, type: query.type, kind: query.kind };
    const [wallet, items, total, s, member] = await Promise.all([
      prisma.wallet.findUniqueOrThrow({ where: { memberId } }),
      prisma.walletTxn.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
      prisma.walletTxn.count({ where }),
      getSettings(),
      prisma.member.findUniqueOrThrow({ where: { id: memberId }, select: { kycStatus: true, status: true, bank: { select: { accountLast4: true, ifsc: true, verified: true, bankName: true, holderName: true } } } }),
    ]);
    const openWithdrawal = await prisma.withdrawal.findFirst({ where: { memberId, status: { in: ['REQUESTED', 'APPROVED'] } }, orderBy: { createdAt: 'desc' } });
    // admin credits / debits: show them as "Admin credit" / "Admin debit" with the reason and the credit / debit note number
    const adjIds = items.filter((t) => t.refType === 'ADJUSTMENT').map((t) => t.refId);
    const adj = adjIds.length ? await prisma.pendingAction.findMany({ where: { id: { in: adjIds } }, select: { id: true, payload: true } }) : [];
    const rows = items.map((t) => {
      if (t.refType !== 'ADJUSTMENT') return { ...t, label: LEDGER_LABEL[t.refType] ?? null };
      const pl = (adj.find((a) => a.id === t.refId)?.payload ?? {}) as { reason?: string; noteNo?: string };
      return { ...t, label: t.type === 'CREDIT' ? 'Admin credit' : 'Admin debit', reason: pl.reason ?? null, noteNo: pl.noteNo ?? null, adjustmentId: t.refId };
    });
    return {
      wallet, items: rows, total, page: query.page, pageSize: query.pageSize,
      rules: {
        minAmount: s.values.withdrawal.minAmount, maxAmount: s.values.withdrawal.maxAmount,
        tdsPercent: s.values.deductions.tdsPercent ?? 0, adminChargePercent: s.values.deductions.adminChargePercent,
        allowedDays: s.values.withdrawal.enforceDays ? s.values.withdrawal.allowedDays : null,
      },
      kycStatus: member.kycStatus, memberStatus: member.status, bank: member.bank, openWithdrawal,
    };
  },
});

m.post('/withdrawals', {
  summary: 'Request a withdrawal from my INCOME wallet to my verified bank account (billing money can never be withdrawn)',
  body: z.object({ amount: z.number({ invalid_type_error: 'Enter the amount' }) }),
  handler: async ({ user, body, req }) => requestWithdrawal(memberOnly(user), body.amount, req),
});

m.post('/withdrawals/:id/cancel', {
  summary: 'Cancel my withdrawal while it is still new (money goes back to my income wallet)',
  handler: ({ user, params, req }) => cancelWithdrawal(params.id, memberOnly(user), req),
});

m.get('/withdrawals/:id/slip', {
  summary: 'Payout slip of a PAID withdrawal (printable HTML)',
  raw: true,
  handler: async ({ user, params, res }) => { res.type('html').send(await renderPayoutSlip(params.id, memberOnly(user))); },
});

m.get('/wallet-adjustments/:id/note', {
  summary: 'My Credit Note / Debit Note for an admin wallet adjustment (HTML)',
  raw: true,
  handler: async ({ user, params, res }) => {
    res.type('html').send(await renderAdjustmentNote(params.id, memberOnly(user)));
  },
});

m.get('/withdrawals', {
  summary: 'My withdrawals',
  query: PageQuery,
  handler: async ({ user, query }) => {
    const where = { memberId: memberOnly(user) };
    const [items, total] = await Promise.all([
      prisma.withdrawal.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
      prisma.withdrawal.count({ where }),
    ]);
    return { items, total, page: query.page, pageSize: query.pageSize };
  },
});

export default m;
