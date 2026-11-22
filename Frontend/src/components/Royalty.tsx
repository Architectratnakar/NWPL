import { useQuery } from '@tanstack/react-query';
import { Crown, Users } from 'lucide-react';
import { get } from '@/api/client';
import { Card, StatCard } from '@/components/ui';
import { date, inr } from '@/lib/format';

/**
 * Daily royalty status of one distributor: the rule, whether they qualify (and why not), today so far,
 * and what they received. Members see their own (/royalty/me); staff see any distributor (/admin/royalty/member/:id).
 */
export function RoyaltyCard({ memberId, compact = false }: { memberId?: string; compact?: boolean }) {
  const path = memberId ? `/admin/royalty/member/${memberId}` : '/royalty/me';
  const { data: r } = useQuery({ queryKey: ['royalty', memberId ?? 'me'], queryFn: () => get(path) });
  if (!r) return null;
  if (!r.enabled && !memberId) return null; // members don't see it until the company switches it on
  return (
    <Card className={compact ? '' : 'mb-6'} title={<span className="flex items-center gap-2"><Crown className="h-4 w-4 text-gold-500" /> Daily royalty{!r.enabled && <span className="text-xs font-normal text-slate-500">(switched off)</span>}</span>}
      subtitle={r.rule}>
      <div className="grid gap-3 sm:grid-cols-3">
        <div className={`rounded-xl p-3 ${r.me.qualifies ? 'bg-brand-50 text-brand-900' : 'bg-amber-50 text-amber-900'}`}>
          <p className="text-sm font-bold">{r.me.qualifies ? (memberId ? '✓ Qualifies for daily royalty' : '✓ You qualify for daily royalty') : (memberId ? 'Does not qualify yet' : 'You don’t qualify yet')}</p>
          {r.me.reasons.map((x: string) => <p key={x} className="mt-1 text-xs">{x}</p>)}
          <p className="mt-1 flex items-center gap-1 text-xs opacity-80"><Users className="h-3.5 w-3.5" /> Direct IDs: {r.me.activeDirects} active · {r.me.allDirects} registered</p>
        </div>
        <div className="rounded-xl bg-slate-50 p-3">
          <p className="text-xs text-slate-500">Today so far {r.today ? `(${date(r.today.day)})` : ''}</p>
          {r.today ? <>
            <p className="text-lg font-bold">{inr(r.today.pool, 2)} <span className="text-xs font-normal text-slate-500">pool</span></p>
            <p className="text-xs text-slate-600">{r.poolPercent}% of {inr(r.today.turnover, 2)} turnover · {r.today.qualifiers} qualifying · {inr(r.today.shareIfNow, 2)} each if the day ended now</p>
          </> : <p className="text-sm text-slate-500">—</p>}
        </div>
        <div className="rounded-xl bg-slate-50 p-3">
          <p className="text-xs text-slate-500">Received so far</p>
          <p className="text-lg font-bold">{inr(r.received.total, 2)}</p>
          <p className="text-xs text-slate-600">{r.received.days} day(s){r.received.recent[0] ? ` · last ${inr(r.received.recent[0].amount, 2)} on ${date(r.received.recent[0].day)}` : ''}</p>
        </div>
      </div>
      {!compact && <p className="mt-3 text-xs text-slate-500">The final share is fixed at midnight (IST) and paid in the next closing to the Income wallet. Pool = {r.poolPercent}% of the day’s turnover, divided equally among everyone who qualifies that day.</p>}
    </Card>
  );
}

/** Small dashboard tile: today's pool so far + qualified distributors so far */
export function RoyaltyTodayTile() {
  const { data: r } = useQuery({ queryKey: ['royalty', 'me'], queryFn: () => get('/royalty/me') });
  if (!r?.enabled || !r.today) return null;
  return (
    <StatCard label="Today's royalty pool so far" value={inr(r.today.pool, 2)} tone="gold" icon={<Crown className="h-5 w-5" />}
      sub={`${r.today.qualifiers} qualified so far · ${r.me.qualifies ? `you'd get ${inr(r.today.shareIfNow, 2)}` : `you need ${r.minDirects} active directs`}`} />
  );
}
