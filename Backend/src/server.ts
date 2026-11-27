import { createApp } from './app';
import { env } from './config/env';
import { propagatePending } from './engine/bv';
import { checkDatabase } from './lib/dbcheck';
import { moveAdjustmentsToBilling } from './services/billingMove';
import { autoCancelUnpaid } from './services/autoCancel';

async function main() {
  const db = await checkDatabase();
  console.log(db.ok ? `✅ Database: ${db.status}` : `\n❌ Database problem: ${db.status}`);
  if (db.fix) console.log(`   ${db.ok ? '👉' : 'Fix:'} ${db.fix}\n`);
  if (env.SUPER_ADMIN_OTP) {
    const to = env.SUPER_ADMIN_OTP_MOBILE || "each Super Admin's own mobile";
    console.log(`🔐 Super Admin login needs an OTP → ${to} (SMS provider: ${env.SMS_PROVIDER})`);
    if (env.SMS_PROVIDER === 'console') console.log('   ⚠️  SMS_PROVIDER=console: no SMS is sent, the OTP is printed in this log. Set fast2sms / msg91 / twilio in Backend/.env for real SMS.');
  } else {
    console.log('🔓 Super Admin OTP is OFF — Super Admin signs in with ID + password (set SUPER_ADMIN_OTP=true to turn it on).');
  }
  // Admin credits given before the Billing wallet existed are moved from the Income wallet to the Billing wallet.
  // Safe on every start: after the first move there is nothing left to move. Switch off with AUTO_MOVE_ADJUSTMENTS=false.
  if (db.ok && env.AUTO_MOVE_ADJUSTMENTS) {
    moveAdjustmentsToBilling({ actor: 'system:startup' })
      .then(({ count, total, rows }) => {
        if (count) console.log(`💳 Moved ₹${total.toFixed(2)} of earlier admin credits to the Billing wallet for ${count} distributor(s): ${rows.filter((r) => Number(r.moved) > 0).map((r) => `${r.code} ₹${r.moved}`).join(', ')}`);
        const failed = rows.filter((r) => r.status.startsWith('FAILED'));
        if (failed.length) console.error('⚠️  Billing wallet move failed for', failed.map((r) => `${r.code}: ${r.status}`).join('; '));
      })
      .catch((e) => console.error('⚠️  Billing wallet move could not run:', e instanceof Error ? e.message : e));
  }
  const app = createApp();
  app.listen(env.PORT, () => {
    console.log(`✅ API running on http://localhost:${env.PORT}`);
    console.log(`📘 Swagger docs   http://localhost:${env.PORT}/api/docs`);
  });

  // Lightweight background worker: push pending BV up the tree every 30 s.
  // (In production run this in a separate worker process / job queue.)
  let dbReady = db.ok;
  setInterval(async () => {
    if (!dbReady) {
      dbReady = (await checkDatabase()).ok; // wait quietly until the tables exist
      if (!dbReady) return;
      console.log('✅ Database is ready now.');
    }
    propagatePending().catch((e) => console.error('BV propagation failed', e));
  }, 30_000);

  // Daily job (checked every hour, runs once per IST day): cancel unpaid orders older than the setting (default 7 days)
  let lastCancelDay = '';
  const cancelJob = () => {
    const day = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    if (!dbReady || day === lastCancelDay) return;
    lastCancelDay = day;
    autoCancelUnpaid()
      .then(({ days, cancelled }) => { if (cancelled.length) console.log(`🧹 Cancelled ${cancelled.length} unpaid order(s) older than ${days} days: ${cancelled.slice(0, 20).join(', ')}${cancelled.length > 20 ? ' …' : ''}`); })
      .catch((e) => { lastCancelDay = ''; console.error('Auto-cancel of unpaid orders failed', e); });
  };
  setTimeout(cancelJob, 60_000);
  setInterval(cancelJob, 60 * 60_000);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
