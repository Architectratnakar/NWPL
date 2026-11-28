/**
 * Member: move money from the INCOME wallet to the BILLING wallet, to shop / activate / pay orders.
 *
 *  1. Old admin credits that are still in the Income wallet (they belong in the Billing wallet) move FREE first —
 *     same rule as services/billingMove.ts.
 *  2. The rest is earnings: it is paid out like a withdrawal — TDS + admin charge from Plan settings
 *     (when incomeToBilling.applyDeductions) — and the NET lands in the Billing wallet. It is recorded as a PAID
 *     Withdrawal (UTR "TO-BILLING-WALLET"), so it shows in the withdrawal list and the TDS report.
 *  Billing wallet money can never go back to the Income wallet or be withdrawn.
 */
import type { Request } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { badRequest } from '../lib/http';
import { audit } from '../lib/audit';
import { getSettings } from '../lib/settings';
import { moveAdjustmentsToBilling } from './billingMove';
import { creditBilling, debitWallet } from './wallet';
import { withdrawalMaths } from './withdrawal';

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
export const TO_BILLING_UTR = 'TO-BILLING-WALLET';

/** What a move of `amount` would do (nothing is changed) */
export async function previewIncomeToBilling(memberId: string, amountIn?: number) {
  const { values: s } = await getSettings();
  const cfg = s.incomeToBilling;
  const m = await prisma.member.findUniqueOrThrow({ where: { id: memberId }, include: { wallet: true } });
  const income = m.wallet?.balance ?? D(0);
  const dry = await moveAdjustmentsToBilling({ dryRun: true, memberCode: m.distributorCode });
  const free = D(dry.rows[0]?.status.startsWith('WOULD MOVE') ? dry.rows[0].moved : 0);
  const amount = amountIn === undefined ? income : Prisma.Decimal.min(D(amountIn), income);
  // all old admin credits move together (they belong in the Billing wallet anyway)
  const freePart = amount.gt(0) ? free : D(0);
  const earnings = Prisma.Decimal.max(amount.sub(freePart), D(0));
  const maths = cfg.applyDeductions ? withdrawalMaths(earnings, s.deductions.tdsPercent, s.deductions.adminChargePercent) : { gross: earnings, tds: D(0), adminCharge: D(0), net: earnings };
  const kycOk = m.kycStatus === 'APPROVED';
  const problems: string[] = [];
  if (!cfg.enabled) problems.push('Moving Income wallet money to the Billing wallet is switched off by the company');
  if (m.status === 'BLOCKED' || m.status === 'TERMINATED') problems.push(`Your ID is ${m.status.toLowerCase()}`);
  if (m.wallet?.onHold) problems.push('Your wallet is on hold. Please contact support.');
  if (earnings.gt(0) && cfg.requireKyc && !kycOk) problems.push(`₹${free.toFixed(2)} of admin credits can move now; for the rest (your earnings) your KYC must be approved first, because TDS is deducted`);
  if (amount.gt(0) && amount.lt(cfg.minAmount) && freePart.lt(amount)) problems.push(`Minimum ₹${cfg.minAmount}`);
  return {
    enabled: cfg.enabled, applyDeductions: cfg.applyDeductions, minAmount: cfg.minAmount, kycOk, incomeBalance: income, billingBalance: m.wallet?.billingBalance ?? D(0),
    adminCreditsInIncome: free, amount, freePart, earnings: maths.gross, tds: maths.tds, adminCharge: maths.adminCharge, earningsNet: maths.net,
    toBilling: freePart.add(maths.net), tdsPercent: s.deductions.tdsPercent, adminChargePercent: s.deductions.adminChargePercent, problems,
  };
}

export async function moveIncomeToBilling(memberId: string, amountIn: number, req: Request) {
  const amount = D(amountIn);
  if (!amount.gt(0) || !amount.mul(100).isInteger()) throw badRequest('Enter an amount in rupees (at most 2 decimals)');
  const p = await previewIncomeToBilling(memberId, amountIn);
  if (amount.gt(p.incomeBalance)) throw badRequest(`Your Income wallet has only ₹${p.incomeBalance.toFixed(2)}`);
  // admin credits may always move (they belong in the Billing wallet); earnings need the checks
  const blocking = p.problems.filter((x) => !(p.earnings.lte(0) && (x.startsWith('Minimum') || x.startsWith('₹'))));
  if (p.earnings.gt(0) && blocking.length) throw badRequest(blocking[0]);
  if (p.earnings.lte(0) && (!p.enabled || blocking.some((x) => x.startsWith('Your ID') || x.startsWith('Your wallet')))) throw badRequest(blocking[0]);
  const m = await prisma.member.findUniqueOrThrow({ where: { id: memberId }, select: { distributorCode: true } });

  let moved = D(0);
  if (p.freePart.gt(0)) {
    const r = await moveAdjustmentsToBilling({ memberCode: m.distributorCode, actor: `member:${memberId}` });
    moved = D(r.rows[0]?.moved ?? 0);
  }
  if (moved.lt(p.freePart)) throw badRequest('The admin credits could not be moved just now — please try again');
  // earnings part = what is left of the request after the free admin credits that actually moved
  const earnings = Prisma.Decimal.max(amount.sub(moved), D(0));
  if (earnings.gt(p.earnings)) throw badRequest('Your wallet changed — please check the amounts again');
  let wd = null;
  if (earnings.gt(0)) {
    const { values: s } = await getSettings();
    const x = s.incomeToBilling.applyDeductions ? withdrawalMaths(earnings, s.deductions.tdsPercent, s.deductions.adminChargePercent) : { gross: earnings, tds: D(0), adminCharge: D(0), net: earnings };
    if (x.net.lte(0)) throw badRequest('Nothing would reach the Billing wallet after deductions');
    wd = await prisma.$transaction(async (tx) => {
      const w = await tx.withdrawal.create({ data: { memberId, gross: x.gross, tds: x.tds, adminCharge: x.adminCharge, net: x.net, status: 'PAID', utr: TO_BILLING_UTR, approvedBy: `member:${memberId}`, paidBy: 'system:income-to-billing', paidAt: new Date() } });
      await debitWallet(tx, memberId, x.gross, 'INCOME_TO_BILLING', w.id, `Moved to the Billing wallet (TDS ₹${x.tds.toFixed(2)}, admin charge ₹${x.adminCharge.toFixed(2)})`);
      await creditBilling(tx, memberId, x.net, 'INCOME_TO_BILLING', w.id, `From your Income wallet: ₹${x.gross.toFixed(2)} − TDS ₹${x.tds.toFixed(2)} − admin charge ₹${x.adminCharge.toFixed(2)}`);
      return w;
    });
  }
  await audit(req, 'WALLET.INCOME_TO_BILLING', 'Member', memberId, { income: p.incomeBalance.toFixed(2), billing: p.billingBalance.toFixed(2) }, { requested: amount.toFixed(2), adminCreditsMoved: moved.toFixed(2), earnings: earnings.toFixed(2), tds: wd?.tds.toFixed(2) ?? '0.00', adminCharge: wd?.adminCharge.toFixed(2) ?? '0.00', net: wd?.net.toFixed(2) ?? '0.00', withdrawalId: wd?.id ?? null });
  const w = await prisma.wallet.findUniqueOrThrow({ where: { memberId } });
  return { adminCreditsMoved: moved, earningsMoved: wd?.gross ?? D(0), tds: wd?.tds ?? D(0), adminCharge: wd?.adminCharge ?? D(0), toBilling: moved.add(wd?.net ?? 0), incomeBalance: w.balance, billingBalance: w.billingBalance };
}
