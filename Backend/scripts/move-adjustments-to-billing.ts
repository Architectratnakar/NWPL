/**
 * ONE-TIME MOVE: admin wallet credits that were given BEFORE the Billing wallet existed are sitting in the
 * INCOME wallet (withdrawable). This moves them to the BILLING wallet (orders only, never withdrawn).
 *
 *   npx tsx scripts/move-adjustments-to-billing.ts --dry-run     # show the list, change NOTHING
 *   npx tsx scripts/move-adjustments-to-billing.ts               # move for real
 *   npx tsx scripts/move-adjustments-to-billing.ts --member NW100849 [--dry-run]   # one distributor only
 *
 * Per distributor:
 *   net  = approved ADJUSTMENT credits in the income wallet − ADJUSTMENT debits from the income wallet
 *          − anything this script already moved before
 *   move = min(net, current income balance)        (money already withdrawn can't be moved)
 * Each move = ONE transaction with two ledger entries (the ledger is append-only, nothing is edited):
 *   DEBIT  kind INCOME  refType BILLING_MOVE  refId <memberId>:<YYYY-MM-DD>
 *   CREDIT kind BILLING refType BILLING_MOVE  refId <memberId>:<YYYY-MM-DD>
 * Running it twice is safe: the second run finds net = 0 (and the same day can never post twice).
 * Prints a CSV of what moved (or would move) at the end, and writes an AuditLog row per distributor.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../src/lib/prisma';

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
const dryRun = process.argv.includes('--dry-run');
const onlyIdx = process.argv.indexOf('--member');
const only = onlyIdx > -1 ? process.argv[onlyIdx + 1]?.toUpperCase() : undefined;
const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10); // IST date

async function main() {
  const memberFilter = only ? await prisma.member.findUnique({ where: { distributorCode: only }, select: { id: true } }) : null;
  if (only && !memberFilter) throw new Error(`Distributor ${only} not found`);

  const sums = await prisma.walletTxn.groupBy({
    by: ['memberId', 'type', 'refType'],
    where: { kind: 'INCOME', refType: { in: ['ADJUSTMENT', 'BILLING_MOVE'] }, ...(memberFilter ? { memberId: memberFilter.id } : {}) },
    _sum: { amount: true },
  });
  const ids = [...new Set(sums.map((s) => s.memberId))];
  const members = await prisma.member.findMany({ where: { id: { in: ids } }, select: { id: true, distributorCode: true, fullName: true, wallet: true } });

  const rows: { code: string; name: string; credits: string; debits: string; alreadyMoved: string; net: string; incomeBefore: string; moved: string; status: string }[] = [];
  for (const m of members.sort((a, b) => a.distributorCode.localeCompare(b.distributorCode))) {
    const get = (type: 'CREDIT' | 'DEBIT', refType: string) => D(sums.find((s) => s.memberId === m.id && s.type === type && s.refType === refType)?._sum.amount ?? 0);
    const credits = get('CREDIT', 'ADJUSTMENT');
    const debits = get('DEBIT', 'ADJUSTMENT');
    const moved = get('DEBIT', 'BILLING_MOVE');
    const net = credits.sub(debits).sub(moved);
    const income = m.wallet?.balance ?? D(0);
    const move = Prisma.Decimal.min(net, income);
    const row = { code: m.distributorCode, name: m.fullName, credits: credits.toFixed(2), debits: debits.toFixed(2), alreadyMoved: moved.toFixed(2), net: net.toFixed(2), incomeBefore: income.toFixed(2), moved: '0.00', status: '' };

    if (net.lte(0)) { rows.push({ ...row, status: 'nothing to move' }); continue; }
    if (move.lte(0)) { rows.push({ ...row, status: 'income wallet is empty (already withdrawn)' }); continue; }
    if (dryRun) { rows.push({ ...row, moved: move.toFixed(2), status: `WOULD MOVE${move.lt(net) ? ' (part — rest already withdrawn)' : ''}` }); continue; }

    const refId = `${m.id}:${today}`;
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
            actorId: 'script:move-adjustments-to-billing', action: 'WALLET.BILLING_MOVE', entity: 'Member', entityId: m.id, ip: 'script',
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

  console.log(dryRun ? '\n🔎 DRY RUN — nothing was changed\n' : '\n✅ Move finished\n');
  if (!rows.length) console.log('No admin credits found in any income wallet. Nothing to move.');
  const total = rows.reduce((a, r) => a.add(r.moved), D(0));
  console.log(`${rows.filter((r) => Number(r.moved) > 0).length} distributor(s), total ₹${total.toFixed(2)} ${dryRun ? 'would move' : 'moved'} to Billing wallets.\n`);
  const cols = ['code', 'name', 'credits', 'debits', 'alreadyMoved', 'net', 'incomeBefore', 'moved', 'status'] as const;
  console.log(cols.join(','));
  for (const r of rows) console.log(cols.map((c) => `"${String(r[c]).replace(/"/g, '""')}"`).join(','));
}

main()
  .catch((e) => { console.error('\n❌', e instanceof Error ? e.message : e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
