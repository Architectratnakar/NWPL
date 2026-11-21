/**
 * Withdrawals — ONLY the INCOME wallet (Wallet.balance) can be withdrawn.
 * The BILLING wallet (admin credits + added funds) is for orders only and is never touched here.
 *
 *   member REQUESTS ─► income wallet debited at once ─► Finance APPROVES ─► bank file ─► PAID with UTR
 *        │                                                  │
 *        └─ member CANCELS (while REQUESTED) → refund        └─ REJECT (reason) → refund
 *
 * Maker-checker (setting on): the admin who approved cannot also mark it paid.
 */
import type { Request } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { badRequest, forbidden, notFound } from '../lib/http';
import { audit } from '../lib/audit';
import { getSettings } from '../lib/settings';
import { creditWallet, debitWallet } from './wallet';

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
const OPEN = ['REQUESTED', 'APPROVED'] as const;
const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

/** What the member would get for an amount (same maths as the request). */
export function withdrawalMaths(amount: Prisma.Decimal.Value, tdsPercent: number | null, adminChargePercent: number) {
  const gross = D(amount).toDecimalPlaces(2);
  const tds = gross.mul(tdsPercent ?? 0).div(100).toDecimalPlaces(2);
  const adminCharge = gross.mul(adminChargePercent ?? 0).div(100).toDecimalPlaces(2);
  return { gross, tds, adminCharge, net: gross.sub(tds).sub(adminCharge) };
}

export async function requestWithdrawal(memberId: string, amountIn: number, req: Request) {
  const { values: s } = await getSettings();
  const member = await prisma.member.findUniqueOrThrow({ where: { id: memberId }, include: { bank: true, wallet: true } });
  if (member.status === 'BLOCKED' || member.status === 'TERMINATED') throw badRequest(`Your ID is ${member.status.toLowerCase()}. Withdrawals are not allowed.`);
  if (member.kycStatus !== 'APPROVED') throw badRequest('Your KYC must be approved before you can withdraw');
  if (!member.bank) throw badRequest('Add your bank account first (Profile → Bank account)');
  if (!member.bank.verified) throw badRequest('Your bank account is not verified yet. Withdrawals are paid only to a verified account.');
  if (member.wallet?.onHold) throw badRequest('Your wallet is on hold. Please contact support.');
  const amount = D(amountIn);
  if (!amount.gt(0)) throw badRequest('Amount must be more than ₹0');
  if (!amount.mul(100).isInteger()) throw badRequest('Amount can have at most 2 decimals (paise)');
  if (amount.lt(s.withdrawal.minAmount)) throw badRequest(`Minimum withdrawal is ₹${s.withdrawal.minAmount}`);
  if (s.withdrawal.maxAmount && amount.gt(s.withdrawal.maxAmount)) throw badRequest(`Maximum per withdrawal is ₹${Number(s.withdrawal.maxAmount).toLocaleString('en-IN')}`);
  const income = member.wallet?.balance ?? D(0);
  if (amount.gt(income)) throw badRequest(`Your Income wallet has only ₹${income.toFixed(2)}. Billing wallet money can't be withdrawn.`);
  if (s.withdrawal.enforceDays) {
    const day = DAYS[new Date(Date.now() + 330 * 60_000).getUTCDay()];
    if (!s.withdrawal.allowedDays.includes(day)) throw badRequest(`Withdrawals are allowed on: ${s.withdrawal.allowedDays.join(', ')}`);
  }
  const open = await prisma.withdrawal.findFirst({ where: { memberId, status: { in: [...OPEN] } } });
  if (open) throw badRequest(`You already have a withdrawal of ₹${open.gross.toFixed(2)} in progress. Wait until it is paid, or cancel it while it is still new.`);

  const { gross, tds, adminCharge, net } = withdrawalMaths(amount, s.deductions.tdsPercent, s.deductions.adminChargePercent);
  return prisma.$transaction(async (tx) => {
    // re-check inside the transaction so two quick clicks can't create two open requests
    if (await tx.withdrawal.findFirst({ where: { memberId, status: { in: [...OPEN] } } })) throw badRequest('You already have a withdrawal in progress');
    const wd = await tx.withdrawal.create({ data: { memberId, gross, tds, adminCharge, net } });
    await debitWallet(tx, memberId, gross, 'WITHDRAWAL', wd.id, `Withdrawal request (net ₹${net.toFixed(2)})`); // INCOME wallet only
    await audit(req, 'WITHDRAWAL.REQUEST', 'Withdrawal', wd.id, { incomeBalance: income.toFixed(2) }, { gross: gross.toFixed(2), tds: tds.toFixed(2), adminCharge: adminCharge.toFixed(2), net: net.toFixed(2) }, tx);
    return wd;
  });
}

/** Member cancels a REQUESTED withdrawal: the money goes back to the income wallet in the same transaction. */
export async function cancelWithdrawal(id: string, memberId: string, req: Request) {
  const w = await prisma.withdrawal.findUnique({ where: { id } });
  if (!w || w.memberId !== memberId) throw notFound('Withdrawal');
  if (w.status !== 'REQUESTED') throw badRequest(`This withdrawal is already ${w.status.toLowerCase()} and can't be cancelled`);
  await prisma.$transaction(async (tx) => {
    const c = await tx.withdrawal.updateMany({ where: { id, status: 'REQUESTED' }, data: { status: 'CANCELLED', rejectReason: 'Cancelled by you' } });
    if (c.count !== 1) throw badRequest('Finance has just picked this up — refresh the page');
    await creditWallet(tx, memberId, w.gross, 'WITHDRAWAL_REFUND', w.id, null, 'Withdrawal cancelled — money back in your Income wallet');
    await audit(req, 'WITHDRAWAL.CANCEL', 'Withdrawal', id, { status: 'REQUESTED' }, { status: 'CANCELLED', refund: w.gross.toFixed(2) }, tx);
  });
  return { ok: true };
}

/** Finance: APPROVE / REJECT (refund, reason required) / PAID (UTR, maker-checker). */
export async function decideWithdrawal(id: string, user: { id: string; role: string }, body: { action: 'APPROVE' | 'REJECT' | 'PAID'; utr?: string; reason?: string }, req: Request) {
  const w = await prisma.withdrawal.findUnique({ where: { id } });
  if (!w) throw notFound('Withdrawal');
  const { values: s } = await getSettings();

  if (body.action === 'APPROVE') {
    if (w.status !== 'REQUESTED') throw badRequest(`Only new requests can be approved (this one is ${w.status.toLowerCase()})`);
    const c = await prisma.withdrawal.updateMany({ where: { id, status: 'REQUESTED' }, data: { status: 'APPROVED', approvedBy: user.id } });
    if (c.count !== 1) throw badRequest('This request was just changed — refresh the page');
  } else if (body.action === 'PAID') {
    if (w.status !== 'APPROVED') throw badRequest('Approve the request first');
    if (s.makerChecker && w.approvedBy === user.id) throw forbidden('You approved this withdrawal. A different admin must mark it paid (maker-checker is on).');
    const utr = (body.utr ?? '').replace(/\s+/g, '').toUpperCase();
    if (!utr) throw badRequest('Enter the bank UTR / reference number');
    if (!/^[A-Z0-9]{6,30}$/.test(utr)) throw badRequest('UTR must be 6–30 letters or digits');
    const dup = await prisma.withdrawal.findFirst({ where: { utr, NOT: { id } }, select: { id: true } });
    if (dup) throw badRequest(`UTR ${utr} is already used on another withdrawal`);
    const c = await prisma.withdrawal.updateMany({ where: { id, status: 'APPROVED' }, data: { status: 'PAID', utr, paidAt: new Date(), paidBy: user.id } });
    if (c.count !== 1) throw badRequest('This request was just changed — refresh the page');
    body = { ...body, utr };
  } else {
    const reason = (body.reason ?? '').trim();
    if (reason.length < 5) throw badRequest('Write why the withdrawal is rejected (at least 5 characters) — the distributor sees it');
    if (!['REQUESTED', 'APPROVED'].includes(w.status)) throw badRequest('This request cannot be rejected');
    await prisma.$transaction(async (tx) => {
      const c = await tx.withdrawal.updateMany({ where: { id, status: w.status }, data: { status: 'REJECTED', approvedBy: user.id, rejectReason: reason } });
      if (c.count !== 1) throw badRequest('This request was just changed — refresh the page');
      await creditWallet(tx, w.memberId, w.gross, 'WITHDRAWAL_REVERSAL', w.id, null, `Withdrawal rejected: ${reason}`);
    });
  }
  await audit(req, `WITHDRAWAL.${body.action}`, 'Withdrawal', w.id, { status: w.status }, { ...body, gross: w.gross.toFixed(2), net: w.net.toFixed(2) });
  return { ok: true };
}

/* ---------- payout slip (printable) ---------- */
const esc = (v: unknown) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const inr = (v: unknown) => '₹' + Number(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export async function renderPayoutSlip(id: string, memberId?: string) {
  const w = await prisma.withdrawal.findUnique({ where: { id }, include: { wallet: { include: { member: { include: { bank: true, user: { select: { mobile: true } } } } } } } });
  if (!w || w.status !== 'PAID' || (memberId && w.memberId !== memberId)) throw notFound('Payout slip');
  const m = w.wallet.member;
  const pct = (part: Prisma.Decimal) => (w.gross.gt(0) ? part.div(w.gross).mul(100).toDecimalPlaces(2).toString() : '0');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Payout slip ${esc(w.utr)}</title>
<style>body{font-family:Arial,sans-serif;color:#1f2937;margin:32px;font-size:13px}h1{color:#14532d;margin:0}table{width:100%;border-collapse:collapse;margin-top:16px}
td,th{border:1px solid #d1d5db;padding:8px;text-align:left}th{background:#ecfdf5}.right{text-align:right}.muted{color:#6b7280;font-size:11px}.top{display:flex;justify-content:space-between;gap:24px}@media print{button{display:none}}</style></head>
<body><button onclick="window.print()" style="float:right;padding:8px 14px">Print / Save PDF</button>
<div class="top"><div><h1>Navarth Wellness Pvt. Ltd.</h1><div class="muted">GSTIN: <b>TO-BE-FILLED</b> · Head office: Ramnagar, Bhiti, Tengara Mod, Bypass, Varanasi</div></div>
<div><h2 style="margin:0">PAYOUT SLIP</h2><div>UTR: <b>${esc(w.utr)}</b></div><div>Paid on: ${w.paidAt ? w.paidAt.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' }) : '—'}</div><div class="muted">Ref: ${esc(w.id)}</div></div></div>
<p><b>Paid to:</b> ${esc(m.fullName)} (${esc(m.distributorCode)})${m.user.mobile ? ` · ${esc(m.user.mobile)}` : ''}<br>
<b>Bank:</b> ${esc(m.bank?.bankName ?? '')} · A/c •••• ${esc(m.bank?.accountLast4 ?? '')} · IFSC ${esc(m.bank?.ifsc ?? '')}</p>
<table><tr><th>Particulars</th><th class="right">Amount</th></tr>
<tr><td>Withdrawal from Income wallet (gross)</td><td class="right">${inr(w.gross)}</td></tr>
<tr><td>Less: TDS (${pct(w.tds)}%)</td><td class="right">− ${inr(w.tds)}</td></tr>
<tr><td>Less: Admin charge (${pct(w.adminCharge)}%)</td><td class="right">− ${inr(w.adminCharge)}</td></tr>
<tr><td><b>Net paid to bank</b></td><td class="right"><b>${inr(w.net)}</b></td></tr></table>
<p class="muted">Requested on ${w.createdAt.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}. TDS is deposited against the PAN on record. Computer-generated document.</p>
</body></html>`;
}
