import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { createModule } from '../../lib/openapi';
import { ROLES } from '../../lib/auth';
import { badRequest } from '../../lib/http';
import { getSettings } from '../../lib/settings';
import { ROYALTY_DAY, royaltyToday, type RoyaltyDaySummary } from '../../engine/royalty';
import { royaltyStatus } from '../royalty';

/* ======================= ADMIN · DAILY ROYALTY REPORT ======================= */
export const royalty = createModule('/admin/royalty', 'Admin · Daily royalty');

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

/** Every royalty day record with its closing's status (PREVIEWED / APPROVED = not paid yet, POSTED = paid). */
async function dayRows() {
  const recs = await prisma.pendingAction.findMany({ where: { action: ROYALTY_DAY }, select: { entityId: true, payload: true, createdAt: true } });
  const closings = await prisma.closing.findMany({ where: { id: { in: [...new Set(recs.map((r) => r.entityId))] } }, select: { id: true, status: true, periodStart: true, periodEnd: true, postedAt: true } });
  return recs
    .map((r) => {
      const p = r.payload as unknown as RoyaltyDaySummary;
      const c = closings.find((x) => x.id === r.entityId);
      return { ...p, closingId: r.entityId, closingStatus: c?.status ?? 'DELETED', paid: c?.status === 'POSTED', postedAt: c?.postedAt ?? null };
    })
    .sort((a, b) => b.day.localeCompare(a.day));
}

royalty.get('/days', {
  summary: 'Daily royalty: one row per IST day (turnover, pool, qualifiers, share each, paid, unpaid). ?format=csv downloads.',
  access: ROLES.REPORTS,
  raw: true,
  query: z.object({
    from: Day.optional(), to: Day.optional(),
    q: z.string().trim().optional().openapi({ description: 'Distributor ID or name — only days on which they were paid' }),
    format: z.enum(['json', 'csv']).default('json'),
  }),
  handler: async ({ query, res }) => {
    if (query.from && query.to && query.to < query.from) throw badRequest('"To" date must be on or after the "From" date');
    let rows = (await dayRows()).filter((r) => (!query.from || r.day >= query.from) && (!query.to || r.day <= query.to));
    if (query.q) {
      const ms = await prisma.member.findMany({ where: { OR: [{ distributorCode: { contains: query.q, mode: 'insensitive' } }, { fullName: { contains: query.q, mode: 'insensitive' } }] }, select: { id: true }, take: 200 });
      const lines = await prisma.closingLine.findMany({ where: { incomeType: 'ROYALTY', memberId: { in: ms.map((m) => m.id) } }, select: { detail: true, closingId: true } });
      const keys = new Set(lines.map((l) => `${l.closingId}:${(l.detail as { day?: string }).day}`));
      rows = rows.filter((r) => keys.has(`${r.closingId}:${r.day}`));
    }
    const sum = (k: keyof RoyaltyDaySummary) => rows.reduce((a, r) => a + Number(r[k] ?? 0), 0);
    const totals = { turnover: sum('turnover'), pool: sum('pool'), paid: rows.filter((r) => r.paid).reduce((a, r) => a + Number(r.totalPaid), 0), waiting: rows.filter((r) => !r.paid).reduce((a, r) => a + Number(r.totalPaid), 0),
      unpaid: rows.reduce((a, r) => a + Number(r.unpaidCap) + Number(r.unpaidRounding) + Number(r.unpaidNoQualifiers), 0) };
    if (query.format === 'csv') {
      const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const head = ['Day', 'Turnover', 'Pool %', 'Carry in', 'Pool', 'Qualifiers', 'Share each', 'Total paid', 'Unpaid (cap)', 'Unpaid (rounding)', 'Unpaid (no qualifiers)', 'Carry out', 'Closing status'];
      const lines = rows.map((r) => [r.day, r.turnover, r.settings?.poolPercent, r.carryIn, r.pool, r.qualifiers, r.paidEach, r.totalPaid, r.unpaidCap, r.unpaidRounding, r.unpaidNoQualifiers, r.carryOut, r.closingStatus].map(esc).join(','));
      lines.push(['TOTAL', totals.turnover.toFixed(2), '', '', totals.pool.toFixed(2), '', '', (totals.paid + totals.waiting).toFixed(2), '', '', '', '', ''].map(esc).join(','));
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="daily-royalty-${query.from ?? 'start'}-${query.to ?? 'today'}.csv"`);
      res.send('﻿' + [head.map(esc).join(','), ...lines].join('\n'));
      return;
    }
    const { values } = await getSettings();
    res.json({ data: { items: rows, totals, enabled: values.features.royaltyCto, settings: values.royalty } });
  },
});

royalty.get('/days/:day', {
  summary: 'One royalty day: the summary and every distributor paid',
  access: ROLES.REPORTS,
  handler: async ({ params }) => {
    const day = Day.parse(params.day);
    const summary = (await dayRows()).find((r) => r.day === day);
    if (!summary) return { summary: null, members: [] };
    const lines = await prisma.closingLine.findMany({
      where: { incomeType: 'ROYALTY', closingId: summary.closingId, detail: { path: ['day'], equals: day } },
      include: { member: { select: { distributorCode: true, fullName: true, user: { select: { mobile: true } } } } },
      orderBy: { member: { distributorCode: 'asc' } },
    });
    return { summary, members: lines.map((l) => ({ memberId: l.memberId, code: l.member.distributorCode, name: l.member.fullName, mobile: l.member.user.mobile, amount: l.amount, directs: (l.detail as { directs?: number }).directs })) };
  },
});

royalty.get('/today', {
  summary: "Today so far (live, nothing saved): turnover, pool, qualifiers right now, share each if the day ended now",
  access: ROLES.REPORTS,
  handler: async () => {
    const { values } = await getSettings();
    const t = await royaltyToday(values.royalty);
    const { qualifierIds, ...rest } = t;
    return { ...rest, enabled: values.features.royaltyCto, startDate: values.royalty.startDate };
  },
});

royalty.get('/member/:id', {
  summary: 'Royalty status of one distributor (qualifies or why not, directs, received so far) — for every staff role',
  access: ROLES.STAFF,
  handler: ({ params }) => royaltyStatus(params.id),
});
