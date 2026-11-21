/**
 * "Add fund" — a member pays the company (UPI / NEFT / IMPS / RTGS / cash deposit) and asks for that money
 * in their BILLING wallet. Billing money can only pay the member's own orders: it can never be withdrawn,
 * transferred or turned into income (no TDS, no admin charge, not in income reports).
 *
 *   member SUBMITS (with UTR + proof) ──► Step 1: Finance VERIFIES the bank credit ──► Step 2: Super Admin APPROVES
 *                                           │                                         │
 *                                           └── or REJECTS (reason)                    └── or REJECTS (reason)
 *
 * The same person can't do both steps. With maker-checker OFF the Super Admin may do both (one click).
 * APPROVE is one transaction: claim the request, add to billingBalance, WalletTxn (BILLING, FUND_ADD, refId = request id,
 * so never twice), number the Fund Receipt (FR/2026-27/000001).
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import multer from 'multer';
import type { Request } from 'express';
import { Prisma, type FundMethod, type FundRequest } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { badRequest, forbidden, notFound } from '../lib/http';
import { audit } from '../lib/audit';
import { nextCounter, istParts } from '../lib/counters';
import { getSettings } from '../lib/settings';
import { env } from '../config/env';
import { creditBilling } from './wallet';

export const FUND_MIN = 100;
export const FUND_MAX = 200_000;
export const FUND_MAX_OPEN = 3;
export const FUND_MAX_AGE_DAYS = 30;
export const FUND_RULE = 'Billing wallet money can only be used to buy Navarth Wellness products and cannot be withdrawn or transferred.';
const OPEN = ['SUBMITTED', 'FINANCE_VERIFIED'] as const;

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);

/* ---------- proof upload (like KYC files) ---------- */
const dir = path.resolve(env.UPLOAD_DIR, 'fund');
fs.mkdirSync(dir, { recursive: true });
export const fundUpload = multer({
  storage: multer.diskStorage({
    destination: dir,
    filename: (_req, file, cb) => cb(null, `${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, ['image/jpeg', 'image/png', 'application/pdf'].includes(file.mimetype)),
});

const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const ymd = (d: Date) => d.toISOString().slice(0, 10);
export const normUtr = (s: string) => s.replace(/\s+/g, '').toUpperCase();

/** Member: raise a request. */
export async function submitFund(
  memberId: string,
  input: { amount: number; method: FundMethod; utr: string; paidOn: Date; note?: string },
  file: Express.Multer.File | undefined,
  req: Request,
) {
  const removeFile = () => file && fs.promises.unlink(file.path).catch(() => undefined);
  try {
    if (!file) throw badRequest('Attach the payment screenshot or receipt (JPG, PNG or PDF, max 5 MB)');
    const member = await prisma.member.findUnique({ where: { id: memberId } });
    if (!member) throw notFound('Distributor');
    if (member.status === 'BLOCKED' || member.status === 'TERMINATED') throw badRequest(`Your ID is ${member.status.toLowerCase()}. Adding funds is not allowed.`);
    const amount = D(input.amount);
    if (!amount.mul(100).isInteger()) throw badRequest('Amount can have at most 2 decimals (paise)');
    if (amount.lt(FUND_MIN) || amount.gt(FUND_MAX)) throw badRequest(`Amount must be between ₹${FUND_MIN} and ₹${FUND_MAX.toLocaleString('en-IN')}`);
    const utr = normUtr(input.utr);
    if (!/^[A-Z0-9]{6,30}$/.test(utr)) throw badRequest('UTR / reference must be 6–30 letters or digits');
    const paid = ymd(input.paidOn);
    const today = istToday();
    const oldest = ymd(new Date(new Date(today).getTime() - FUND_MAX_AGE_DAYS * 86_400_000));
    if (paid > today) throw badRequest('The payment date cannot be in the future');
    if (paid < oldest) throw badRequest(`Payments older than ${FUND_MAX_AGE_DAYS} days can't be added here. Please contact support.`);
    const open = await prisma.fundRequest.count({ where: { memberId, status: { in: [...OPEN] } } });
    if (open >= FUND_MAX_OPEN) throw badRequest(`You already have ${open} requests waiting. Wait for them to be checked before adding more.`);
    if (await prisma.fundRequest.findUnique({ where: { utr } })) throw badRequest(`UTR ${utr} has already been used for a fund request`);

    return await prisma.$transaction(async (tx) => {
      const r = await tx.fundRequest.create({
        data: { memberId, amount: amount.toDecimalPlaces(2), method: input.method, utr, paidOn: new Date(`${paid}T00:00:00Z`), proofFileKey: `fund/${file.filename}`, note: input.note?.trim() || null },
      });
      await audit(req, 'FUND.SUBMIT', 'FundRequest', r.id, undefined, { amount: r.amount.toFixed(2), method: r.method, utr, paidOn: paid }, tx);
      return r;
    });
  } catch (e) {
    await removeFile();
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw badRequest(`UTR ${normUtr(input.utr)} has already been used for a fund request`);
    throw e;
  }
}

/** Member: cancel own request while it is still SUBMITTED. */
export async function cancelFund(id: string, memberId: string, req: Request) {
  const r = await prisma.fundRequest.findUnique({ where: { id } });
  if (!r || r.memberId !== memberId) throw notFound('Fund request');
  await prisma.$transaction(async (tx) => {
    const c = await tx.fundRequest.updateMany({ where: { id, status: 'SUBMITTED' }, data: { status: 'CANCELLED' } });
    if (c.count !== 1) throw badRequest('Only a request that is still waiting for Finance can be cancelled');
    await audit(req, 'FUND.CANCEL', 'FundRequest', id, { status: r.status }, { status: 'CANCELLED', amount: r.amount.toFixed(2) }, tx);
  });
  return { ok: true };
}

type Staff = { id: string; role: string };
async function load(id: string) {
  const r = await prisma.fundRequest.findUnique({ where: { id } });
  if (!r) throw notFound('Fund request');
  return r;
}

/** Step 1 — Finance (or Super Admin) confirms the money is in the company bank account. */
export async function verifyFund(id: string, user: Staff, req: Request) {
  if (!['ADMIN_FINANCE', 'ADMIN_SUPER'].includes(user.role)) throw forbidden('Only a Finance admin or the Super Admin can verify');
  const r = await load(id);
  if (r.status !== 'SUBMITTED') throw badRequest(`This request is already ${r.status.toLowerCase().replace('_', ' ')}`);
  await prisma.$transaction(async (tx) => {
    const c = await tx.fundRequest.updateMany({ where: { id, status: 'SUBMITTED' }, data: { status: 'FINANCE_VERIFIED', financeBy: user.id, financeAt: new Date() } });
    if (c.count !== 1) throw badRequest('This request was just changed by someone else — refresh the page');
    await audit(req, 'FUND.VERIFY', 'FundRequest', id, { status: 'SUBMITTED' }, { status: 'FINANCE_VERIFIED', amount: r.amount.toFixed(2), utr: r.utr }, tx);
  });
  return { ok: true };
}

/** Receipt number per Indian financial year: FR/2026-27/000001 */
async function nextReceiptNo(db: Prisma.TransactionClient) {
  const { y, m } = istParts();
  const fy = m >= 4 ? y : y - 1;
  const n = await nextCounter(db, `fund_receipt_${fy}`, 1);
  return `FR/${fy}-${String((fy + 1) % 100).padStart(2, '0')}/${String(n).padStart(6, '0')}`;
}

/** Step 2 — Super Admin approves: money goes into the BILLING wallet (one transaction, never twice). */
export async function approveFund(id: string, user: Staff, req: Request) {
  if (user.role !== 'ADMIN_SUPER') throw forbidden('Only the Super Admin can give the final approval');
  const r = await load(id);
  const { values } = await getSettings();
  const both = r.status === 'SUBMITTED'; // single admin: verify + approve in one go
  if (both && values.makerChecker) throw badRequest('Finance must verify this payment first (step 1). With maker-checker off, the Super Admin may do both steps.');
  if (!both && r.status !== 'FINANCE_VERIFIED') throw badRequest(`This request is already ${r.status.toLowerCase().replace('_', ' ')}`);
  if (!both && r.financeBy === user.id && values.makerChecker) throw forbidden('You verified this payment in step 1. A different admin must give the final approval (maker-checker is on).');

  return prisma.$transaction(
    async (tx) => {
      const now = new Date();
      const claimed = await tx.fundRequest.updateMany({
        where: { id, status: both ? 'SUBMITTED' : 'FINANCE_VERIFIED' },
        data: { status: 'APPROVED', approvedBy: user.id, approvedAt: now, ...(both ? { financeBy: user.id, financeAt: now } : {}) },
      });
      if (claimed.count !== 1) throw badRequest('This request was already decided by someone else');
      const member = await tx.member.findUniqueOrThrow({ where: { id: r.memberId }, include: { wallet: true } });
      if (member.status === 'BLOCKED' || member.status === 'TERMINATED') throw badRequest(`${member.distributorCode} is ${member.status.toLowerCase()}. Reject this request instead.`);
      const before = member.wallet?.billingBalance ?? D(0);
      const receiptNo = await nextReceiptNo(tx);
      const t = await creditBilling(tx, r.memberId, r.amount, 'FUND_ADD', r.id, `Fund added · ${receiptNo} · ${r.method} ${r.utr}`);
      await tx.fundRequest.update({ where: { id }, data: { receiptNo, walletTxnId: t.id } });
      await audit(req, 'FUND.APPROVE', 'FundRequest', id, { status: r.status, billingBalance: before.toFixed(2) },
        { status: 'APPROVED', receiptNo, amount: r.amount.toFixed(2), billingBalance: t.balanceAfter.toFixed(2), bothSteps: both }, tx);
      return { id, receiptNo, billingBalance: t.balanceAfter };
    },
    { maxWait: 10_000, timeout: 20_000 },
  );
}

/** Reject at step 1 (Finance / Super Admin) or step 2 (Super Admin). The wallet is not touched. */
export async function rejectFund(id: string, user: Staff, reason: string, req: Request) {
  const r = await load(id);
  const { values } = await getSettings();
  if (r.status === 'SUBMITTED') {
    if (!['ADMIN_FINANCE', 'ADMIN_SUPER'].includes(user.role)) throw forbidden();
  } else if (r.status === 'FINANCE_VERIFIED') {
    if (user.role !== 'ADMIN_SUPER') throw forbidden('Only the Super Admin can reject a request that Finance has verified');
    if (r.financeBy === user.id && values.makerChecker) throw forbidden('You verified this payment in step 1. A different admin must decide step 2 (maker-checker is on).');
  } else throw badRequest(`This request is already ${r.status.toLowerCase()}`);
  await prisma.$transaction(async (tx) => {
    const c = await tx.fundRequest.updateMany({ where: { id, status: r.status }, data: { status: 'REJECTED', rejectReason: reason.trim(), rejectedBy: user.id } });
    if (c.count !== 1) throw badRequest('This request was just changed by someone else — refresh the page');
    await audit(req, 'FUND.REJECT', 'FundRequest', id, { status: r.status }, { status: 'REJECTED', reason: reason.trim(), amount: r.amount.toFixed(2) }, tx);
  });
  return { ok: true };
}

/** Rows with distributor + admin names for lists and CSV. */
export async function describeFunds(items: FundRequest[]) {
  const memberIds = [...new Set(items.map((i) => i.memberId))];
  const userIds = [...new Set(items.flatMap((i) => [i.financeBy, i.approvedBy, i.rejectedBy]).filter(Boolean))] as string[];
  const [members, users] = await Promise.all([
    prisma.member.findMany({ where: { id: { in: memberIds } }, select: { id: true, distributorCode: true, fullName: true, status: true, user: { select: { mobile: true } }, wallet: { select: { billingBalance: true } } } }),
    prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, email: true, mobile: true, role: true } }),
  ]);
  const who = (id: string | null) => {
    if (!id) return null;
    const u = users.find((x) => x.id === id);
    return u ? `${u.email ?? u.mobile} (${u.role.replace('ADMIN_', '').toLowerCase()})` : id;
  };
  return items.map((i) => {
    const m = members.find((x) => x.id === i.memberId);
    return {
      id: i.id, status: i.status, amount: Number(i.amount), method: i.method, utr: i.utr, paidOn: ymd(i.paidOn), note: i.note,
      receiptNo: i.receiptNo, rejectReason: i.rejectReason, createdAt: i.createdAt, financeAt: i.financeAt, approvedAt: i.approvedAt,
      financeBy: i.financeBy, financeByName: who(i.financeBy), approvedByName: who(i.approvedBy), rejectedByName: who(i.rejectedBy),
      member: { id: i.memberId, code: m?.distributorCode ?? '—', name: m?.fullName ?? '—', mobile: m?.user.mobile ?? null, status: m?.status ?? 'DELETED', billingBalance: Number(m?.wallet?.billingBalance ?? 0) },
    };
  });
}

/** Absolute path of a proof file. memberId limits it to that member's own request. */
export async function fundProofPath(id: string, memberId?: string) {
  const r = await prisma.fundRequest.findUnique({ where: { id } });
  if (!r || (memberId && r.memberId !== memberId)) throw notFound('Proof file');
  const file = path.resolve(env.UPLOAD_DIR, r.proofFileKey);
  if (!file.startsWith(path.resolve(env.UPLOAD_DIR)) || !fs.existsSync(file)) throw notFound('Proof file');
  return file;
}

/* ---------- Fund Receipt (printable) ---------- */
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const inr = (v: unknown) => '₹' + Number(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export async function renderFundReceipt(id: string, memberId?: string) {
  const r = await prisma.fundRequest.findUnique({ where: { id } });
  if (!r || r.status !== 'APPROVED' || (memberId && r.memberId !== memberId)) throw notFound('Fund receipt');
  const [row] = await describeFunds([r]);
  const txn = r.walletTxnId ? await prisma.walletTxn.findUnique({ where: { id: r.walletTxnId } }) : null;
  const at = r.approvedAt ?? r.updatedAt;
  return `<!doctype html><html><head><meta charset="utf-8"><title>Fund Receipt ${esc(r.receiptNo)}</title>
<style>body{font-family:Arial,sans-serif;color:#1f2937;margin:32px;font-size:13px}h1{color:#14532d;margin:0}table{width:100%;border-collapse:collapse;margin-top:16px}
th,td{border:1px solid #d1d5db;padding:8px;text-align:left}th{background:#ecfdf5}.muted{color:#6b7280;font-size:11px}.right{text-align:right}.top{display:flex;justify-content:space-between;gap:24px}
.rule{margin-top:14px;padding:10px;border:1px solid #f59e0b;background:#fffbeb;font-weight:bold}.sign{margin-top:48px;display:flex;justify-content:space-between}.sign div{border-top:1px solid #9ca3af;padding-top:4px;width:200px;text-align:center}@media print{button{display:none}}</style></head>
<body><button onclick="window.print()" style="float:right;padding:8px 14px">Print / Save PDF</button>
<div class="top"><div><h1>Navarth Wellness Pvt. Ltd.</h1><div class="muted">Jiyo Zindagi Shaan Se · GSTIN: <b>TO-BE-FILLED</b> · Head office: Ramnagar, Bhiti, Tengara Mod, Bypass, Varanasi</div></div>
<div><h2 style="margin:0">FUND RECEIPT</h2><div>No: <b>${esc(r.receiptNo)}</b></div><div>Date: ${at.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' })}</div></div></div>
<p><b>Received from:</b> ${esc(row.member.name)} (${esc(row.member.code)})${row.member.mobile ? ` · ${esc(row.member.mobile)}` : ''}</p>
<table><thead><tr><th>Payment method</th><th>UTR / reference</th><th>Paid on</th><th class="right">Amount</th></tr></thead>
<tbody><tr><td>${esc(r.method.replace('_', ' '))}</td><td>${esc(r.utr)}</td><td>${esc(row.paidOn)}</td><td class="right"><b>${inr(r.amount)}</b></td></tr></tbody></table>
<table style="width:360px;margin-left:auto"><tr><td>Added to</td><td class="right">Billing wallet</td></tr>
<tr><td><b>Billing wallet after</b></td><td class="right"><b>${txn ? inr(txn.balanceAfter) : '—'}</b></td></tr></table>
<div class="rule">${esc(FUND_RULE)}</div>
<p class="muted">Verified by ${esc(row.financeByName)}${r.financeAt ? ` on ${r.financeAt.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}` : ''} · Approved by ${esc(row.approvedByName)} on ${at.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}</p>
<p class="muted">This is a receipt for money added to the Billing wallet. It is not a tax invoice and not income. Computer-generated document.</p>
<div class="sign"><div>Verified by (Finance)</div><div>Authorised signatory</div></div>
</body></html>`;
}
