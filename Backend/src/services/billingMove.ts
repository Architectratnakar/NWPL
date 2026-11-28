/**
 * Move admin wallet credits that were given BEFORE the Billing wallet existed (or with an older version of the code)
 * from the INCOME wallet (withdrawable) to the BILLING wallet (orders only, never withdrawn).
 *
 * Per distributor:
 *   net  = approved ADJUSTMENT credits in the income wallet − ADJUSTMENT debits from the income wallet − already moved
 *   move = min(net, current income balance)        (money already withdrawn can't be moved)
 * Each move = ONE transaction, two ledger entries (append-only ledger, nothing edited) + an AuditLog row:
 *   DEBIT  kind INCOME  refType BILLING_MOVE  refId <memberId>:<YYYY-MM-DD>
 *   CREDIT kind BILLING refType BILLING_MOVE  refId <memberId>:<YYYY-MM-DD>
 * Safe to run any number of times: once moved, net = 0. Used by scripts/move-adjustments-to-billing.ts
 * and automatically when the server starts.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);

export interface MoveRow { code: string; name: string; credits: string; debits: string; alreadyMoved: string; net: string; incomeBefore: string; moved: string; status: string }

export async function moveAdjustmentsToBilling(opts: { dryRun?: boolean; memberCode?: string; actor?: string } = {}) {
  const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10); // IST date
  const memberFilter = opts.memberCode ? await prisma.member.findUnique({ where: { distributorCode: opts.memberCode.toUpperCase() }, select: { id: true } }) : null;
  if (opts.memberCode && !memberFilter) throw new Error(`Distributor ${opts.memberCode} not found`);

  const sums = await prisma.walletTxn.groupBy({
    by: ['memberId', 'type', 'refType'],
    where: { kind: 'INCOME', refType: { in: ['ADJUSTMENT', 'BILLING_MOVE'] }, ...(memberFilter ? { memberId: memberFilter.id } : {}) },
    _sum: { amount: true },
  });
  // admin adjustments that came in as a closing line of type ADJUSTMENT (older "credit through closing") are admin credits too
  const viaClosing = await prisma.walletTxn.groupBy({
    by: ['memberId'],
    where: { kind: 'INCOME', type: 'CREDIT', refType: 'CLOSING_LINE', incomeType: 'ADJUSTMENT', ...(memberFilter ? { memberId: memberFilter.id } : {}) },
    _sum: { amount: true },
  });
  const ids = [...new Set([...sums.map((s) => s.memberId), ...viaClosing.map((s) => s.memberId)])];
  const members = await prisma.member.findMany({ where: { id: { in: ids } }, select: { id: true, distributorCode: true, fullName: true, wallet: true } });

  const rows: MoveRow[] = [];
  for (const m of members.sort((a, b) => a.distributorCode.localeCompare(b.distributorCode))) {
    const get = (type: 'CREDIT' | 'DEBIT', refType: string) => D(sums.find((s) => s.memberId === m.id && s.type === type && s.refType === refType)?._sum.amount ?? 0);
    const credits = get('CREDIT', 'ADJUSTMENT').add(D(viaClosing.find((v) => v.memberId === m.id)?._sum.amount ?? 0));
    const debits = get('DEBIT', 'ADJUSTMENT');
    const moved = get('DEBIT', 'BILLING_MOVE');
    const net = credits.sub(debits).sub(moved);
    const income = m.wallet?.balance ?? D(0);
    const move = Prisma.Decimal.min(net, income);
    const row: MoveRow = { code: m.distributorCode, name: m.fullName, credits: credits.toFixed(2), debits: debits.toFixed(2), alreadyMoved: moved.toFixed(2), net: net.toFixed(2), incomeBefore: income.toFixed(2), moved: '0.00', status: '' };

    if (net.lte(0)) { rows.push({ ...row, status: 'nothing to move' }); continue; }
    if (move.lte(0)) { rows.push({ ...row, status: 'income wallet is empty (already withdrawn)' }); continue; }
    if (opts.dryRun) { rows.push({ ...row, moved: move.toFixed(2), status: `WOULD MOVE${move.lt(net) ? ' (part — rest already withdrawn)' : ''}` }); continue; }

    // unique per move (the ledger key may be used once); moving twice is still impossible because net drops to 0
    const refId = `${m.id}:${today}:${Date.now()}`;
    try {
      await prisma.$transaction(async (tx) => {
        const dec = await tx.wallet.updateMany({ where: { memberId: m.id, balance: { gte: move } }, data: { balance: { decrement: move }, billingBalance: { increment: move } } });
        if (dec.count !== 1) throw new Error('income balance changed — run again');
        const w = await tx.wallet.findUniqueOrThrow({ where: { memberId: m.id } });
        const note = 'Admin credits moved to the Billing wallet (orders only, cannot be withdrawn)';
        await tx.walletTxn.create({ data: { memberId: m.id, type: 'DEBIT', kind: 'INCOME', amount: move, balanceAfter: w.balance, refType: 'BILLING_MOVE', refId, note } });
        await tx.walletTxn.create({ data: { memberId: m.id, type: 'CREDIT', kind: 'BILLING', amount: move, balanceAfter: w.billingBalance, refType: 'BILLING_MOVE', refId, note } });
        await tx.auditLog.create({
          data: {
            actorId: opts.actor ?? 'system:move-adjustments-to-billing', action: 'WALLET.BILLING_MOVE', entity: 'Member', entityId: m.id, ip: 'system',
            before: { incomeBalance: income.toFixed(2), billingBalance: (m.wallet?.billingBalance ?? D(0)).toFixed(2) },
            after: { moved: move.toFixed(2), incomeBalance: w.balance.toFixed(2), billingBalance: w.billingBalance.toFixed(2), credits: credits.toFixed(2), debits: debits.toFixed(2) },
          },
        });
      });
      rows.push({ ...row, moved: move.toFixed(2), status: `MOVED${move.lt(net) ? ' (part — rest already withdrawn)' : ''}` });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      rows.push({ ...row, status: /Unique constraint/i.test(msg) ? 'already moved today' : `FAILED: ${msg.split('\n')[0]}` });
    }
  }
  const total = rows.reduce((a, r) => a.add(r.moved), D(0));
  return { rows, total, count: rows.filter((r) => Number(r.moved) > 0).length };
}
