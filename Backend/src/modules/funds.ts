import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { createModule, memberOnly, PageQuery } from '../lib/openapi';
import { badRequest } from '../lib/http';
import { getSettings } from '../lib/settings';
import {
  FUND_MAX, FUND_MAX_AGE_DAYS, FUND_MAX_OPEN, FUND_MIN, FUND_RULE, cancelFund, describeFunds, fundProofPath, fundUpload, renderFundReceipt, submitFund,
} from '../services/fund';

/* ======================= MEMBER · ADD FUND (Billing wallet) ======================= */
const m = createModule('/finance/funds', 'Add fund');

const Method = z.enum(['UPI', 'NEFT', 'IMPS', 'RTGS', 'CASH_DEPOSIT']);

m.get('/', {
  summary: 'My Billing wallet, the company account to pay into, and my fund requests',
  query: PageQuery,
  handler: async ({ user, query }) => {
    const memberId = memberOnly(user);
    const where = { memberId };
    const [items, total, wallet, { values }] = await Promise.all([
      prisma.fundRequest.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
      prisma.fundRequest.count({ where }),
      prisma.wallet.findUnique({ where: { memberId } }),
      getSettings(),
    ]);
    const open = await prisma.fundRequest.count({ where: { memberId, status: { in: ['SUBMITTED', 'FINANCE_VERIFIED'] } } });
    return {
      billingBalance: wallet?.billingBalance ?? 0,
      companyAccount: values.fund.companyAccount,
      rules: { min: FUND_MIN, max: FUND_MAX, maxOpen: FUND_MAX_OPEN, openNow: open, maxAgeDays: FUND_MAX_AGE_DAYS, text: FUND_RULE },
      items: (await describeFunds(items)).map(({ financeByName, approvedByName, rejectedByName, financeBy, raisedByName, ...r }) => r), // members don't see staff logins
      total, page: query.page, pageSize: query.pageSize,
    };
  },
});

m.post('/', {
  summary: 'Ask for money I paid to the company to be added to my Billing wallet (with payment proof)',
  use: [fundUpload.single('file')],
  multipart: {
    amount: z.string().openapi({ description: `₹${FUND_MIN} – ₹${FUND_MAX}, at most 2 decimals` }),
    method: Method,
    utr: z.string().openapi({ description: 'Bank UTR / UPI reference (6–30 letters or digits, can be used only once)' }),
    paidOn: z.string().openapi({ description: 'YYYY-MM-DD, not in the future, not older than 30 days' }),
    note: z.string().optional(),
    file: z.string().openapi({ type: 'string', format: 'binary', description: 'JPG / PNG / PDF, max 5 MB' }),
  },
  handler: async ({ user, req }) => {
    const parsed = z.object({
      amount: z.coerce.number({ invalid_type_error: 'Enter the amount' }),
      method: Method,
      utr: z.string().trim().min(1, 'Enter the UTR / reference number'),
      paidOn: z.coerce.date({ invalid_type_error: 'Enter the date you paid' }),
      note: z.string().trim().max(300).optional(),
    }).safeParse(req.body);
    if (!parsed.success) {
      if (req.file) await import('fs').then((fs) => fs.promises.unlink(req.file!.path).catch(() => undefined));
      throw badRequest(parsed.error.issues[0]?.message ?? 'Check the form');
    }
    const r = await submitFund(memberOnly(user), parsed.data, req.file, req);
    return { id: r.id, status: r.status };
  },
});

m.post('/:id/cancel', {
  summary: 'Cancel my request while it is still waiting for Finance',
  handler: ({ user, params, req }) => cancelFund(params.id, memberOnly(user), req),
});

m.get('/:id/proof', {
  summary: 'My uploaded payment proof',
  raw: true,
  handler: async ({ user, params, res }) => res.sendFile(await fundProofPath(params.id, memberOnly(user))),
});

m.get('/:id/receipt', {
  summary: 'My Fund Receipt (printable HTML) for an approved request',
  raw: true,
  handler: async ({ user, params, res }) => { res.type('html').send(await renderFundReceipt(params.id, memberOnly(user))); },
});

export const funds = m;
