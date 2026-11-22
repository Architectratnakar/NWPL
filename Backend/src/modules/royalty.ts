import { prisma } from '../lib/prisma';
import { createModule, memberOnly } from '../lib/openapi';
import { getSettings } from '../lib/settings';
import { royaltyToday } from '../engine/royalty';

/* ======================= MEMBER · DAILY ROYALTY ======================= */
const m = createModule('/royalty', 'Daily royalty');

/** Royalty status of one distributor (used by the member page and the admin distributor page). */
export async function royaltyStatus(memberId: string) {
    const { values } = await getSettings();
    const s = values.royalty;
    const me = await prisma.member.findUniqueOrThrow({ where: { id: memberId }, select: { status: true, sponsorId: true, parentId: true } });
    const [allDirects, activeDirects, lines, sum] = await Promise.all([
      prisma.member.count({ where: { sponsorId: memberId, status: { notIn: ['BLOCKED', 'TERMINATED'] } } }),
      prisma.member.count({ where: { sponsorId: memberId, status: 'ACTIVE', activatedAt: { not: null } } }),
      prisma.closingLine.findMany({ where: { memberId, incomeType: 'ROYALTY', closing: { status: 'POSTED' } }, orderBy: { id: 'desc' }, take: 60, select: { amount: true, detail: true } }),
      prisma.closingLine.aggregate({ where: { memberId, incomeType: 'ROYALTY', closing: { status: 'POSTED' } }, _sum: { amount: true }, _count: true }),
    ]);
    const directs = s.directsMustBeActive ? activeDirects : allDirects;
    const isCompany = !me.sponsorId && !me.parentId;
    const reasons: string[] = [];
    if (s.memberMustBeActive && me.status !== 'ACTIVE') reasons.push('Activate your ID with a joining package');
    if (directs < s.minDirects) reasons.push(`You need ${s.minDirects} ${s.directsMustBeActive ? 'active ' : ''}direct IDs — you have ${directs}`);
    if (isCompany && s.excludeCompanyId) reasons.push('The Company ID does not take a share');
    const today = values.features.royaltyCto ? await royaltyToday(s) : null;
    const qualifies = reasons.length === 0;
    return {
      enabled: values.features.royaltyCto,
      rule: `${s.poolPercent}% of the company's turnover each day, shared equally among distributors with ${s.minDirects} ${s.directsMustBeActive ? 'active ' : ''}direct IDs`,
      poolPercent: s.poolPercent, minDirects: s.minDirects, directsMustBeActive: s.directsMustBeActive,
      me: { qualifies, reasons, directs, activeDirects, allDirects },
      today: today && { day: today.day, turnover: today.turnover, pool: today.pool, qualifiers: today.qualifiers, shareIfNow: today.paidEach, includesMe: today.qualifierIds.includes(memberId) },
      received: { total: sum._sum.amount ?? 0, days: sum._count, recent: lines.map((l) => ({ day: (l.detail as { day?: string }).day, amount: l.amount, qualifiers: (l.detail as { qualifiers?: number }).qualifiers, pool: (l.detail as { pool?: string }).pool })) },
    };
}

m.get('/me', {
  summary: 'Daily royalty for me: the rule, whether I qualify (and why not), today so far, and what I received',
  handler: async ({ user }) => royaltyStatus(memberOnly(user)),
});

export const royaltyMe = m;
