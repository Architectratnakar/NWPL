/**
 * Daily job: unpaid orders older than settings.orders.autoCancelUnpaidDays (default 7, 0 = never) are cancelled.
 * An order with an online payment started in the last 30 minutes is left alone (the member may be paying right now).
 * Each cancel writes an audit row (by SYSTEM, with the reason); the member sees the reason on My orders.
 */
import { prisma } from '../lib/prisma';
import { getSettings } from '../lib/settings';
import { cancelOrder } from './orderRemove';

export async function autoCancelUnpaid(now = new Date()) {
  const { values: s } = await getSettings();
  const days = Number(s.orders?.autoCancelUnpaidDays ?? 0);
  if (!days || days < 1) return { days, cancelled: [] as string[] };
  const before = new Date(now.getTime() - days * 86_400_000);
  const recentPay = new Date(now.getTime() - 30 * 60_000);
  const list = await prisma.order.findMany({
    where: { status: 'PENDING_PAYMENT', paidAt: null, createdAt: { lt: before }, payments: { none: { status: 'CREATED', createdAt: { gte: recentPay } } } },
    select: { id: true, orderNo: true },
    take: 500,
  });
  const cancelled: string[] = [];
  for (const o of list) {
    try {
      await cancelOrder(o.id, null, { by: 'SYSTEM', reason: `Not paid within ${days} days — cancelled automatically. Place a new order when you are ready.` });
      cancelled.push(o.orderNo);
    } catch {
      /* paid or changed meanwhile */
    }
  }
  return { days, cancelled };
}
