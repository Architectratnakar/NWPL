/**
 * ONE-TIME MOVE (also runs automatically when the server starts — this script is for checking / running it by hand):
 * admin wallet credits sitting in the INCOME wallet are moved to the BILLING wallet (orders only, never withdrawn).
 *
 *   npx tsx scripts/move-adjustments-to-billing.ts --dry-run                  # show the list, change NOTHING
 *   npx tsx scripts/move-adjustments-to-billing.ts                            # move for real
 *   npx tsx scripts/move-adjustments-to-billing.ts --member NW100849 [--dry-run]
 *
 * See src/services/billingMove.ts for the exact rules. Safe to run again: the second run moves nothing.
 */
import { prisma } from '../src/lib/prisma';
import { moveAdjustmentsToBilling } from '../src/services/billingMove';

const dryRun = process.argv.includes('--dry-run');
const i = process.argv.indexOf('--member');
const memberCode = i > -1 ? process.argv[i + 1] : undefined;

async function main() {
  const { rows, total, count } = await moveAdjustmentsToBilling({ dryRun, memberCode, actor: 'script:move-adjustments-to-billing' });
  console.log(dryRun ? '\n🔎 DRY RUN — nothing was changed\n' : '\n✅ Move finished\n');
  if (!rows.length) console.log('No admin credits found in any income wallet. Nothing to move.');
  console.log(`${count} distributor(s), total ₹${total.toFixed(2)} ${dryRun ? 'would move' : 'moved'} to Billing wallets.\n`);
  const cols = ['code', 'name', 'credits', 'debits', 'alreadyMoved', 'net', 'incomeBefore', 'moved', 'status'] as const;
  console.log(cols.join(','));
  for (const r of rows) console.log(cols.map((c) => `"${String(r[c]).replace(/"/g, '""')}"`).join(','));
}

main()
  .catch((e) => { console.error('\n❌', e instanceof Error ? e.message : e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
