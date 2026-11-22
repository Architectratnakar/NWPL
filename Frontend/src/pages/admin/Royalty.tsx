import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Crown, Download, Search } from 'lucide-react';
import { get, openAuthed } from '@/api/client';
import { Badge, Button, Callout, Card, DataTable, Input, Modal, PageHeader, StatCard } from '@/components/ui';
import { date, inr } from '@/lib/format';

/** Admin › Daily royalty: one row per IST day, drill down to the distributors paid. Super Admin, Finance, Ops, Compliance. */
export default function Royalty() {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const bad = from && to && to < from;
  const params = { from: from || undefined, to: to || undefined, q: q.trim() || undefined };
  const { data, isLoading } = useQuery({ queryKey: ['royalty-days', params], queryFn: () => get('/admin/royalty/days', params), enabled: !bad });
  const { data: today } = useQuery({ queryKey: ['royalty-today'], queryFn: () => get('/admin/royalty/today'), refetchInterval: 60_000 });
  const csv = () => {
    const u = new URLSearchParams({ format: 'csv' });
    if (from) u.set('from', from);
    if (to) u.set('to', to);
    if (q.trim()) u.set('q', q.trim());
    openAuthed(`/admin/royalty/days?${u}`, `daily-royalty-${from || 'start'}-${to || 'today'}.csv`);
  };
  const s = data?.settings;
  return (
    <div>
      <PageHeader icon={<Crown className="h-5 w-5" />} title="Daily royalty"
        subtitle={s ? `${s.poolPercent}% of each day's company turnover, shared equally among distributors with ${s.minDirects} ${s.directsMustBeActive ? 'active ' : ''}direct IDs` : 'Daily royalty pool and payouts'}
        actions={<Button variant="outline" icon={<Download className="h-4 w-4" />} onClick={csv}>Download CSV</Button>} />
      {data && !data.enabled && <div className="mb-4"><Callout tone="warn" title="Daily royalty is switched off">The Super Admin can switch it on and set the rules in Plan settings → Daily royalty.</Callout></div>}
      {data?.enabled && <div className="mb-4"><Callout tone="info">Paid from {s?.startDate ? date(s.startDate) : 'the day it was switched on'}. Each day is worked out once, in the first closing after that day’s midnight (IST), and paid to the Income wallet when that closing is posted.</Callout></div>}
      <div className="mb-5 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard label="Today so far (live)" value={inr(today?.pool, 2)} sub={today ? `${today.poolPercent ?? s?.poolPercent}% of ${inr(today.turnover, 2)} · ${today.qualifiers} qualifying · ${inr(today.paidEach, 2)} each` : undefined} tone="gold" />
        <StatCard label="Turnover (filtered days)" value={inr(data?.totals.turnover, 2)} />
        <StatCard label="Paid to wallets" value={inr(data?.totals.paid, 2)} sub={data?.totals.waiting ? `${inr(data.totals.waiting, 2)} in closings not yet posted` : undefined} tone="plum" />
        <StatCard label="Kept by the company" value={inr(data?.totals.unpaid, 2)} sub="No qualifiers, daily limit, leftover paise" tone="blue" />
      </div>
      <div className="mb-4 grid gap-2 sm:grid-cols-[1fr_160px_160px] lg:w-[620px]">
        <div className="relative"><Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" /><Input className="pl-9" placeholder="Distributor ID or name (days they were paid)" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        <Input type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} aria-label="From day" />
        <Input type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} aria-label="To day" />
      </div>
      <Card noPad>
        <DataTable loading={isLoading} rows={data?.items} onRowClick={(r: any) => setOpen(r.day)} empty={bad ? '"To" must be on or after "From"' : 'No royalty days yet'} columns={[
          { key: 'day', header: 'Day', render: (r: any) => <b>{date(r.day)}</b> },
          { key: 'turnover', header: 'Turnover', align: 'right', render: (r: any) => <span>{inr(r.turnover, 2)}{Number(r.returnedTurnover) > 0 && <span className="block text-[11px] text-slate-500">after {inr(r.returnedTurnover, 2)} returns</span>}</span> },
          { key: 'pool', header: 'Pool', align: 'right', render: (r: any) => <span>{inr(r.pool, 2)}{Number(r.carryIn) > 0 && <span className="block text-[11px] text-slate-500">incl. {inr(r.carryIn, 2)} carried</span>}</span> },
          { key: 'qualifiers', header: 'Qualified', align: 'right', render: (r: any) => r.qualifiers },
          { key: 'paidEach', header: 'Each', align: 'right', render: (r: any) => <b>{inr(r.paidEach, 2)}</b> },
          { key: 'totalPaid', header: 'Total', align: 'right', render: (r: any) => inr(r.totalPaid, 2) },
          { key: 'unpaid', header: 'Kept / carried', align: 'right', render: (r: any) => {
            const kept = Number(r.unpaidCap) + Number(r.unpaidRounding) + Number(r.unpaidNoQualifiers);
            return <span className="text-xs">{kept ? inr(kept, 2) : '—'}{Number(r.carryOut) > 0 && <span className="block text-brand-700">{inr(r.carryOut, 2)} → next day</span>}</span>;
          } },
          { key: 'status', header: 'Status', render: (r: any) => <Badge status={r.paid ? 'PAID' : 'PENDING'}>{r.paid ? 'Paid' : r.closingStatus === 'APPROVED' ? 'Approved, not posted' : 'In preview'}</Badge> },
        ]} />
      </Card>
      {open && <DayModal day={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

function DayModal({ day, onClose }: { day: string; onClose: () => void }) {
  const { data } = useQuery({ queryKey: ['royalty-day', day], queryFn: () => get(`/admin/royalty/days/${day}`) });
  const s = data?.summary;
  return (
    <Modal open onClose={onClose} title={`Daily royalty · ${date(day)}`} size="lg">
      {!s ? <p className="text-sm text-slate-500">Loading…</p> : (
        <div className="space-y-4">
          <div className="grid gap-2 text-sm sm:grid-cols-2">
            <p>Turnover: <b>{inr(s.turnover, 2)}</b> <span className="text-xs text-slate-500">({s.orders} paid orders{s.returns ? `, ${s.returns} returns` : ''}; base: {s.settings?.turnoverBase})</span></p>
            <p>Pool: <b>{s.settings?.poolPercent}% = {inr(s.poolFromTurnover, 2)}</b>{Number(s.carryIn) > 0 && ` + ${inr(s.carryIn, 2)} carried = ${inr(s.pool, 2)}`}</p>
            <p>Qualified: <b>{s.qualifiers}</b> (with {s.settings?.minDirects}+ {s.settings?.directsMustBeActive ? 'active ' : ''}directs)</p>
            <p>Each: <b>{inr(s.paidEach, 2)}</b>{s.capApplied && ' (daily limit applied)'} · total {inr(s.totalPaid, 2)}</p>
            <p className="text-xs text-slate-500 sm:col-span-2">Kept by the company: limit {inr(s.unpaidCap, 2)} · leftover paise {inr(s.unpaidRounding, 2)} · no qualifiers {inr(s.unpaidNoQualifiers, 2)}{Number(s.carryOut) > 0 ? ` · carried to next day ${inr(s.carryOut, 2)}` : ''}</p>
          </div>
          <div className="overflow-hidden rounded-xl border border-slate-200">
            <DataTable rows={data.members} empty={s.qualifiers ? 'Nothing paid' : 'Nobody qualified this day'} columns={[
              { key: 'code', header: 'Distributor', render: (r: any) => <div><b>{r.name}</b><p className="text-xs text-brand-700">{r.code}{r.mobile ? ` · ${r.mobile}` : ''}</p></div> },
              { key: 'directs', header: 'Directs', align: 'right', render: (r: any) => r.directs ?? '—' },
              { key: 'amount', header: 'Royalty', align: 'right', render: (r: any) => <b>{inr(r.amount, 2)}</b> },
            ]} />
          </div>
        </div>
      )}
    </Modal>
  );
}
