/**
 * DAILY ROYALTY
 *
 *   Example: Ram has sponsored 2 direct IDs. Today the company's turnover was ₹10,000.
 *   10% of it = ₹1,000 is today's royalty pool. Ram alone qualifies → he gets ₹1,000.
 *   4 people qualify → ₹250 each.
 *
 *   Qualified = sponsored at least `minDirects` direct IDs (active ones, by default) and is ACTIVE.
 *   Pool      = poolPercent % of that Indian calendar day's turnover (+ carry from yesterday, if switched on).
 *   Share     = pool ÷ qualifiers, rounded DOWN to paise (leftover paise stay with the company).
 *
 *   Paid through the normal closing (preview → approve by a 2nd admin → post) as ROYALTY lines into the
 *   INCOME wallet. Worked out once per IST day, in the FIRST closing that ends after that day's midnight —
 *   so with 3 closings a day it is still paid only once. Skipped days are paid one by one.
 *
 *   Each processed day gets ONE summary record (PendingAction, action 'ROYALTY_DAY', entityId = closing id),
 *   so a day can never be paid twice, days with no qualifiers are remembered, and carry-forward works.
 *   Deleting a not-yet-posted closing deletes its records → those days are free again.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import type { RoyaltySettings } from '../lib/settings';

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
export const ROYALTY_DAY = 'ROYALTY_DAY';
const IST = 330 * 60_000;
const DAY_MS = 86_400_000;
const MAX_DAYS_PER_CLOSING = 62;

/* ------------------------------------------------------------------ */
/* Pure maths (unit-tested in royalty.test.ts)                         */
/* ------------------------------------------------------------------ */
const floor2 = (v: Prisma.Decimal) => v.toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN);

export interface RoyaltyDayInput {
  turnover: Prisma.Decimal.Value;
  poolPercent: number;
  qualifiers: number;
  carryIn?: Prisma.Decimal.Value;
  maxPerMember?: number | null;
  carryForwardUnpaid?: boolean;
}
export interface RoyaltyDayResult {
  turnover: string;
  poolFromTurnover: string;
  carryIn: string;
  pool: string;
  qualifiers: number;
  share: string;        // pool ÷ qualifiers, rounded down
  paidEach: string;     // share after the cap
  totalPaid: string;
  unpaidCap: string;    // above the per-member cap → stays with the company
  unpaidRounding: string; // leftover paise → stays with the company
  unpaidNoQualifiers: string;
  carryOut: string;     // goes into tomorrow's pool (only if carryForwardUnpaid and nobody qualified)
  capApplied: boolean;
}

export function computeRoyaltyDay(i: RoyaltyDayInput): RoyaltyDayResult {
  const turnover = Prisma.Decimal.max(D(i.turnover), 0);
  const poolFromTurnover = floor2(turnover.mul(i.poolPercent).div(100));
  const carryIn = D(i.carryIn ?? 0);
  const pool = poolFromTurnover.add(carryIn);
  const n = Math.max(0, Math.floor(i.qualifiers));
  const zero = D(0);
  if (n === 0) {
    const carry = i.carryForwardUnpaid ? pool : zero;
    return {
      turnover: turnover.toFixed(2), poolFromTurnover: poolFromTurnover.toFixed(2), carryIn: carryIn.toFixed(2), pool: pool.toFixed(2), qualifiers: 0,
      share: '0.00', paidEach: '0.00', totalPaid: '0.00', unpaidCap: '0.00', unpaidRounding: '0.00',
      unpaidNoQualifiers: i.carryForwardUnpaid ? '0.00' : pool.toFixed(2), carryOut: carry.toFixed(2), capApplied: false,
    };
  }
  const share = floor2(pool.div(n));
  const cap = i.maxPerMember != null && i.maxPerMember >= 0 ? D(i.maxPerMember) : null;
  const paidEach = cap && share.gt(cap) ? cap : share;
  const totalPaid = paidEach.mul(n);
  const unpaidCap = share.sub(paidEach).mul(n);
  const unpaidRounding = pool.sub(share.mul(n));
  return {
    turnover: turnover.toFixed(2), poolFromTurnover: poolFromTurnover.toFixed(2), carryIn: carryIn.toFixed(2), pool: pool.toFixed(2), qualifiers: n,
    share: share.toFixed(2), paidEach: paidEach.toFixed(2), totalPaid: totalPaid.toFixed(2), unpaidCap: unpaidCap.toFixed(2), unpaidRounding: unpaidRounding.toFixed(2),
    unpaidNoQualifiers: '0.00', carryOut: '0.00', capApplied: !!cap && share.gt(cap),
  };
}

/** IST calendar day 'YYYY-MM-DD' → [start, end) as real instants */
export function istDayRange(day: string) {
  const start = new Date(new Date(`${day}T00:00:00Z`).getTime() - IST);
  return { start, end: new Date(start.getTime() + DAY_MS) };
}
export const istDayOf = (d: Date) => new Date(d.getTime() + IST).toISOString().slice(0, 10);
export const nextDay = (day: string) => new Date(new Date(`${day}T00:00:00Z`).getTime() + DAY_MS).toISOString().slice(0, 10);
export const prevDay = (day: string) => new Date(new Date(`${day}T00:00:00Z`).getTime() - DAY_MS).toISOString().slice(0, 10);

/**
 * Which IST days a closing ending at `periodEnd` should pay: every day from startDate whose midnight has passed
 * (by periodEnd AND by now), that no existing closing has taken yet. Pure — unit-tested.
 */
export function daysToPay(startDate: string | null | undefined, periodEnd: Date, now: Date, taken: Set<string>, max = MAX_DAYS_PER_CLOSING) {
  if (!startDate || !/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return [];
  const limit = Math.min(periodEnd.getTime(), now.getTime());
  const days: string[] = [];
  for (let d = startDate; istDayRange(d).end.getTime() <= limit && days.length < max; d = nextDay(d)) {
    if (!taken.has(d)) days.push(d);
  }
  return days;
}

/* ------------------------------------------------------------------ */
/* Database                                                            */
/* ------------------------------------------------------------------ */
const PAID_STATES = ['PAID', 'INVOICED', 'SHIPPED', 'DELIVERED', 'RETURNED'] as const;

function baseSum(rows: { subTotal: Prisma.Decimal; grandTotal: Prisma.Decimal; bvTotal: Prisma.Decimal }[], base: RoyaltySettings['turnoverBase']) {
  return rows.reduce((a, o) => a.add(base === 'GRAND_TOTAL' ? o.grandTotal : base === 'BV' ? o.bvTotal : o.subTotal), D(0));
}

/** That day's turnover: orders PAID that day − orders RETURNED that day (return approval date from the audit log). */
export async function dayTurnover(day: string, s: RoyaltySettings) {
  const { start, end } = istDayRange(day);
  const notBilling: Prisma.OrderWhereInput = s.excludeBillingWalletOrders ? { payments: { none: { gateway: 'BILLING_WALLET', status: { in: ['SUCCESS', 'REFUNDED'] } } } } : {};
  const paid = await prisma.order.findMany({
    where: { paidAt: { gte: start, lt: end }, status: { in: [...PAID_STATES] }, ...notBilling },
    select: { subTotal: true, grandTotal: true, bvTotal: true },
  });
  const approvals = await prisma.auditLog.findMany({ where: { action: 'RETURN.APPROVE', createdAt: { gte: start, lt: end } }, select: { entityId: true } });
  const returnIds = approvals.map((a) => a.entityId).filter(Boolean) as string[];
  const returned = returnIds.length
    ? await prisma.order.findMany({ where: { status: 'RETURNED', returns: { some: { id: { in: returnIds } } }, ...notBilling }, select: { subTotal: true, grandTotal: true, bvTotal: true } })
    : [];
  const paidSum = baseSum(paid, s.turnoverBase);
  const returnedSum = baseSum(returned, s.turnoverBase);
  return { paid: paidSum, returned: returnedSum, turnover: Prisma.Decimal.max(paidSum.sub(returnedSum), 0), orders: paid.length, returns: returned.length };
}

/** Distributors who qualify at the END of that day (directs sponsored and active by then). */
export async function dayQualifiers(day: string, s: RoyaltySettings) {
  const { end } = istDayRange(day);
  const directWhere: Prisma.MemberWhereInput = {
    sponsorId: { not: null },
    createdAt: { lt: end },
    ...(s.directsMustBeActive ? { status: 'ACTIVE', activatedAt: { lt: end } } : { status: { notIn: ['BLOCKED', 'TERMINATED'] } }),
  };
  const groups = await prisma.member.groupBy({ by: ['sponsorId'], where: directWhere, _count: { _all: true } });
  const enough = groups.filter((g) => g._count._all >= s.minDirects && g.sponsorId).map((g) => ({ id: g.sponsorId!, directs: g._count._all }));
  if (!enough.length) return [];
  const members = await prisma.member.findMany({
    where: {
      id: { in: enough.map((e) => e.id) },
      createdAt: { lt: end },
      ...(s.memberMustBeActive ? { status: 'ACTIVE', activatedAt: { lt: end } } : { status: { notIn: ['BLOCKED', 'TERMINATED'] } }),
      // the Company ID (top of the tree) is not a distributor: it never takes a share
      ...(s.excludeCompanyId ? { NOT: { parentId: null, sponsorId: null } } : {}),
    },
    select: { id: true, distributorCode: true },
  });
  return members.map((m) => ({ id: m.id, code: m.distributorCode, directs: enough.find((e) => e.id === m.id)!.directs }));
}

/** Days already taken by an existing (not deleted) closing, and their carry-out. */
async function takenDays() {
  const rows = await prisma.pendingAction.findMany({ where: { action: ROYALTY_DAY }, select: { payload: true } });
  const taken = new Map<string, string>();
  for (const r of rows) {
    const p = r.payload as { day?: string; carryOut?: string };
    if (p.day) taken.set(p.day, p.carryOut ?? '0.00');
  }
  return taken;
}

export interface RoyaltyDaySummary extends RoyaltyDayResult { day: string; orders: number; returns: number; paidTurnover: string; returnedTurnover: string; settings: Partial<RoyaltySettings> }

/**
 * Closing step: ROYALTY lines + one summary per paid day. Nothing is written here — runClosing() saves both
 * together (and removes both if the closing fails or is deleted).
 */
export async function royaltyClosingLines(closingId: string, periodEnd: Date, s: RoyaltySettings, now = new Date()) {
  const taken = await takenDays();
  const days = daysToPay(s.startDate, periodEnd, now, new Set(taken.keys()));
  const lines: Prisma.ClosingLineCreateManyInput[] = [];
  const summaries: RoyaltyDaySummary[] = [];
  for (const day of days) {
    const carryIn = s.carryForwardUnpaid ? D(summaries.find((x) => x.day === prevDay(day))?.carryOut ?? taken.get(prevDay(day)) ?? 0) : D(0);
    const t = await dayTurnover(day, s);
    const q = await dayQualifiers(day, s);
    const r = computeRoyaltyDay({ turnover: t.turnover, poolPercent: s.poolPercent, qualifiers: q.length, carryIn, maxPerMember: s.maxPerMemberPerDay, carryForwardUnpaid: s.carryForwardUnpaid });
    const used = { poolPercent: s.poolPercent, minDirects: s.minDirects, directsMustBeActive: s.directsMustBeActive, memberMustBeActive: s.memberMustBeActive, turnoverBase: s.turnoverBase, maxPerMemberPerDay: s.maxPerMemberPerDay, carryForwardUnpaid: s.carryForwardUnpaid };
    summaries.push({ ...r, day, orders: t.orders, returns: t.returns, paidTurnover: t.paid.toFixed(2), returnedTurnover: t.returned.toFixed(2), settings: used });
    if (D(r.paidEach).gt(0)) {
      for (const m of q) {
        lines.push({
          closingId, memberId: m.id, incomeType: 'ROYALTY', amount: r.paidEach,
          detail: {
            day, turnover: r.turnover, turnoverBase: s.turnoverBase, poolPercent: s.poolPercent, pool: r.pool, carryIn: r.carryIn,
            qualifiers: r.qualifiers, share: r.share, paidEach: r.paidEach, capApplied: r.capApplied, directs: m.directs, minDirects: s.minDirects,
            rule: `${s.poolPercent}% of the company's turnover shared equally among distributors with ${s.minDirects} directs`,
          },
        });
      }
    }
  }
  return { lines, summaries };
}

/** Today so far (for the member dashboard): live turnover × %, qualifiers right now. Nothing is saved. */
export async function royaltyToday(s: RoyaltySettings, now = new Date()) {
  const day = istDayOf(now);
  const t = await dayTurnover(day, s);
  const q = await dayQualifiers(day, s);
  const r = computeRoyaltyDay({ turnover: t.turnover, poolPercent: s.poolPercent, qualifiers: q.length, maxPerMember: s.maxPerMemberPerDay });
  return { day, ...r, qualifierIds: q.map((x) => x.id) };
}
