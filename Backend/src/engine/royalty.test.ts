import { describe, expect, it } from 'vitest';
import { computeRoyaltyDay, daysToPay, istDayRange } from './royalty';

const day = (turnover: number, qualifiers: number, extra: Partial<Parameters<typeof computeRoyaltyDay>[0]> = {}) =>
  computeRoyaltyDay({ turnover, poolPercent: 10, qualifiers, ...extra });

describe('daily royalty maths', () => {
  it('Ram example: ₹10,000 turnover × 10% = ₹1,000; Ram alone gets ₹1,000', () => {
    const r = day(10_000, 1);
    expect(r.pool).toBe('1000.00');
    expect(r.paidEach).toBe('1000.00');
    expect(r.totalPaid).toBe('1000.00');
  });

  it('Ram example: 4 qualifiers → ₹250 each', () => {
    const r = day(10_000, 4);
    expect(r.paidEach).toBe('250.00');
    expect(r.totalPaid).toBe('1000.00');
    expect(r.unpaidRounding).toBe('0.00');
  });

  it('rounds DOWN to paise; leftover paise stay with the company', () => {
    const r = day(10_000, 3); // 1000 / 3
    expect(r.paidEach).toBe('333.33');
    expect(r.totalPaid).toBe('999.99');
    expect(r.unpaidRounding).toBe('0.01');
  });

  it('pool itself is rounded down (10% of ₹10,000.55 = ₹1,000.05)', () => {
    expect(day(10_000.55, 1).pool).toBe('1000.05');
    expect(day(10_000.59, 1).pool).toBe('1000.05');
  });

  it('cap per member per day: the extra stays with the company', () => {
    const r = day(10_000, 2, { maxPerMember: 300 }); // share 500, cap 300
    expect(r.share).toBe('500.00');
    expect(r.paidEach).toBe('300.00');
    expect(r.unpaidCap).toBe('400.00');
    expect(r.capApplied).toBe(true);
  });

  it('no qualifiers → nothing paid, whole pool unpaid (no carry)', () => {
    const r = day(10_000, 0);
    expect(r.totalPaid).toBe('0.00');
    expect(r.unpaidNoQualifiers).toBe('1000.00');
    expect(r.carryOut).toBe('0.00');
  });

  it('carry forward: no qualifiers today → pool goes to tomorrow', () => {
    const today = day(10_000, 0, { carryForwardUnpaid: true });
    expect(today.carryOut).toBe('1000.00');
    expect(today.unpaidNoQualifiers).toBe('0.00');
    const tomorrow = day(5_000, 2, { carryIn: today.carryOut, carryForwardUnpaid: true });
    expect(tomorrow.pool).toBe('1500.00');
    expect(tomorrow.paidEach).toBe('750.00');
  });

  it('turnover never below zero (more returns than sales)', () => {
    const r = day(-2_000, 2);
    expect(r.turnover).toBe('0.00');
    expect(r.totalPaid).toBe('0.00');
  });

  it('zero turnover → nothing to share', () => {
    expect(day(0, 5).paidEach).toBe('0.00');
  });
});

describe('which days a closing pays', () => {
  const at = (iso: string) => new Date(iso);
  // IST midnight of 22 Nov 2026 = 2026-11-21T18:30Z
  it('IST day boundaries', () => {
    const r = istDayRange('2026-11-22');
    expect(r.start.toISOString()).toBe('2026-11-21T18:30:00.000Z');
    expect(r.end.toISOString()).toBe('2026-11-22T18:30:00.000Z');
  });

  it('today is NOT paid before midnight IST', () => {
    // closing of 22 Nov run at 22 Nov 23:00 IST (period ends at midnight, but midnight has not come)
    expect(daysToPay('2026-11-22', at('2026-11-22T18:30:00Z'), at('2026-11-22T17:30:00Z'), new Set())).toEqual([]);
  });

  it('first closing after midnight pays yesterday; later closings that day pay nothing more', () => {
    const now = at('2026-11-23T03:00:00Z'); // 23 Nov 08:30 IST
    const first = daysToPay('2026-11-22', at('2026-11-23T02:30:00Z'), now, new Set());
    expect(first).toEqual(['2026-11-22']);
    // 2nd and 3rd closing of 23 Nov: 22 Nov is already taken, 23 Nov not complete
    expect(daysToPay('2026-11-22', at('2026-11-23T10:30:00Z'), at('2026-11-23T11:00:00Z'), new Set(first))).toEqual([]);
    expect(daysToPay('2026-11-22', at('2026-11-23T18:30:00Z'), at('2026-11-23T18:00:00Z'), new Set(first))).toEqual([]);
  });

  it('skipped days are each paid separately', () => {
    const days = daysToPay('2026-11-20', at('2026-11-23T10:00:00Z'), at('2026-11-23T10:00:00Z'), new Set(['2026-11-20']));
    expect(days).toEqual(['2026-11-21', '2026-11-22']);
  });

  it('nothing before the start date; no start date = nothing', () => {
    expect(daysToPay('2026-11-23', at('2026-11-23T10:00:00Z'), at('2026-11-23T10:00:00Z'), new Set())).toEqual([]);
    expect(daysToPay(null, at('2026-11-23T10:00:00Z'), at('2026-11-23T10:00:00Z'), new Set())).toEqual([]);
  });

  it('a closing never pays days after its own period end', () => {
    // closing for 21 Nov run late on 23 Nov: pays 21 Nov only
    expect(daysToPay('2026-11-21', at('2026-11-21T18:30:00Z'), at('2026-11-23T18:00:00Z'), new Set())).toEqual(['2026-11-21']);
  });
});
