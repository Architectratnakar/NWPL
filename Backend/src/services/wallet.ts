import { Prisma, type IncomeType } from '@prisma/client';
import type { Tx } from '../lib/prisma';
import { badRequest } from '../lib/http';

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);

/** Credit a wallet. The unique (refType, refId, type) index makes this idempotent at DB level. */
export async function creditWallet(
  db: Tx,
  memberId: string,
  amount: Prisma.Decimal.Value,
  refType: string,
  refId: string,
  incomeType: IncomeType | null = null,
  note?: string,
) {
  const amt = D(amount);
  if (amt.lte(0)) return null;
  const w = await db.wallet.upsert({
    where: { memberId },
    create: { memberId, balance: amt },
    update: { balance: { increment: amt } },
  });
  return db.walletTxn.create({
    data: { memberId, type: 'CREDIT', incomeType, amount: amt, balanceAfter: w.balance, refType, refId, note },
  });
}

/** Debit a wallet; fails if the balance is too low (checked atomically). */
export async function debitWallet(db: Tx, memberId: string, amount: Prisma.Decimal.Value, refType: string, refId: string, note?: string) {
  const amt = D(amount);
  const updated = await db.wallet.updateMany({ where: { memberId, balance: { gte: amt } }, data: { balance: { decrement: amt } } });
  if (updated.count !== 1) throw badRequest('Not enough money in the Income wallet');
  const w = await db.wallet.findUniqueOrThrow({ where: { memberId } });
  return db.walletTxn.create({
    data: { memberId, type: 'DEBIT', amount: amt, balanceAfter: w.balance, refType, refId, note },
  });
}

/* ---------------- BILLING wallet ----------------
 * Admin credits and added funds. It can ONLY pay the member's own orders: never withdrawn,
 * transferred or turned into income (no TDS, no admin charge, not in income reports).
 * Ledger rows use kind = BILLING and balanceAfter = billing balance after the entry.
 */

/** Add to the BILLING wallet (idempotent through the unique refType + refId + type index). */
export async function creditBilling(db: Tx, memberId: string, amount: Prisma.Decimal.Value, refType: string, refId: string, note?: string) {
  const amt = D(amount);
  if (amt.lte(0)) throw badRequest('Amount must be more than ₹0');
  const w = await db.wallet.upsert({
    where: { memberId },
    create: { memberId, billingBalance: amt },
    update: { billingBalance: { increment: amt } },
  });
  return db.walletTxn.create({
    data: { memberId, type: 'CREDIT', kind: 'BILLING', amount: amt, balanceAfter: w.billingBalance, refType, refId, note },
  });
}

/** Take from the BILLING wallet; fails if the billing balance is too low (checked atomically). */
export async function debitBilling(db: Tx, memberId: string, amount: Prisma.Decimal.Value, refType: string, refId: string, note?: string) {
  const amt = D(amount);
  const updated = await db.wallet.updateMany({ where: { memberId, billingBalance: { gte: amt } }, data: { billingBalance: { decrement: amt } } });
  if (updated.count !== 1) {
    const w = await db.wallet.findUnique({ where: { memberId } });
    throw badRequest(`Not enough money in the Billing wallet: ₹${amt.toFixed(2)} needed, ₹${(w?.billingBalance ?? D(0)).toFixed(2)} available.`);
  }
  const w = await db.wallet.findUniqueOrThrow({ where: { memberId } });
  return db.walletTxn.create({
    data: { memberId, type: 'DEBIT', kind: 'BILLING', amount: amt, balanceAfter: w.billingBalance, refType, refId, note },
  });
}
