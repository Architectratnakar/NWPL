import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { BadgeCheck, CheckCheck, Download, FileText, Image as ImageIcon, Landmark, PlusCircle, Search, XCircle } from 'lucide-react';
import { RaiseFundModal } from '@/components/RaiseFund';
import { get, openAuthed, post } from '@/api/client';
import { useAuth } from '@/auth/AuthContext';
import { Badge, Button, Callout, Card, DataTable, Field, Input, Modal, PageHeader, Pagination, StatCard, Tabs, Textarea } from '@/components/ui';
import { date, dateTime, inr } from '@/lib/format';
import { useAction } from '@/lib/hooks';

type Tab = 'SUBMITTED' | 'FINANCE_VERIFIED' | 'APPROVED' | 'REJECTED' | 'CANCELLED';
const KEYS = ['fund-requests', 'admin-member'];

/** Admin › Fund requests: step 1 Finance verifies the bank credit, step 2 Super Admin approves → Billing wallet. */
export default function FundRequests() {
  const { hasRole } = useAuth();
  const isSuper = hasRole('ADMIN_SUPER');
  const [status, setStatus] = useState<Tab>(isSuper ? 'FINANCE_VERIFIED' : 'SUBMITTED');
  const [page, setPage] = useState(1);
  const [q, setQ] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const params = { status, page, q: q.trim() || undefined, from: from || undefined, to: to || undefined };
  const { data, isLoading } = useQuery({ queryKey: ['fund-requests', params], queryFn: () => get('/admin/fund-requests', params), enabled: !(from && to && to < from) });
  const [act, setAct] = useState<{ kind: 'verify' | 'approve' | 'reject'; r: any } | null>(null);
  const [reason, setReason] = useState('');
  const [raise, setRaise] = useState(false);
  const { busy, run } = useAction();

  const mc = data?.makerChecker ?? true;
  const me = data?.me;
  const canVerify = (r: any) => r.status === 'SUBMITTED';
  // step 2 = a different admin than step 1, and the Super Admin must be one of the two (same rule as the server)
  const step2 = (r: any) => {
    if (r.financeBy === me) return !mc && isSuper;
    return isSuper || r.financeByRole === 'ADMIN_SUPER';
  };
  const canApprove = (r: any) => (r.status === 'FINANCE_VERIFIED' && step2(r)) || (r.status === 'SUBMITTED' && !mc && isSuper);
  const canReject = (r: any) => r.status === 'SUBMITTED' || (r.status === 'FINANCE_VERIFIED' && step2(r));
  const waitingFor = (r: any) => (r.financeBy === me ? (isSuper ? 'You verified it — a Finance admin (or another Super Admin) must approve' : 'You verified it — waiting for the Super Admin') : 'Waiting for the Super Admin');
  const csv = () => {
    const u = new URLSearchParams({ format: 'csv', status });
    if (q.trim()) u.set('q', q.trim());
    if (from) u.set('from', from);
    if (to) u.set('to', to);
    openAuthed(`/admin/fund-requests?${u}`, `fund-requests-${status.toLowerCase()}-${new Date().toISOString().slice(0, 10)}.csv`);
  };
  const go = () => {
    if (!act) return;
    const { kind, r } = act;
    const call = kind === 'reject' ? () => post(`/admin/fund-requests/${r.id}/reject`, { reason: reason.trim() }) : () => post(`/admin/fund-requests/${r.id}/${kind}`);
    const msg = kind === 'verify' ? (isSuper ? 'Verified — now a Finance admin approves (step 2)' : 'Verified — now waiting for the Super Admin') : kind === 'approve' ? `${inr(r.amount, 2)} added to ${r.member.name}'s Billing wallet` : 'Request rejected';
    run('act', call, { success: msg, invalidate: KEYS }).then((res: any) => {
      if (res) { setAct(null); setReason(''); if (kind === 'approve') openAuthed(`/admin/fund-requests/${r.id}/receipt`); }
    });
  };

  return (
    <div>
      <PageHeader icon={<Landmark className="h-5 w-5" />} title="Fund requests" subtitle="Members add money to their Billing wallet: one admin verifies the bank credit, a second admin approves (the Super Admin is always one of the two)"
        actions={<>
          <Button icon={<PlusCircle className="h-4 w-4" />} onClick={() => setRaise(true)}>New fund request</Button>
          <Button variant="outline" icon={<Download className="h-4 w-4" />} onClick={csv}>Download CSV</Button>
        </>} />
      <details className="mb-5 rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-700">
        <summary className="cursor-pointer font-semibold">How fund requests work</summary>
        <ol className="mt-3 list-decimal space-y-1.5 pl-5">
          <li><b>Raised by the distributor</b> (Add Fund page): they pay the company account shown there, then send the amount, UTR, date and a screenshot. It appears under <b>Waiting for Finance</b>.</li>
          <li><b>Raised by an admin</b> (“New fund request”, or <b>Add fund</b> on a distributor’s page): for cash paid at the office or a bank credit the distributor didn’t report. Raised by a <b>Finance admin</b> → counts as step 1 and goes straight to <b>Waiting for Super Admin</b>. Raised by the <b>Super Admin</b> → Finance verifies first.</li>
          <li><b>Step 1 · Finance</b> checks the money really reached the company bank account → <b>Verify</b> (or Reject with a reason).</li>
          <li><b>Step 2 · a second admin</b> → <b>Approve</b>: the money goes to the distributor’s <b>Billing wallet</b> and a numbered Fund Receipt is issued (or Reject with a reason). If Finance verified, the <b>Super Admin</b> approves; if the <b>Super Admin</b> verified, a <b>Finance admin</b> approves. The Super Admin is always one of the two.</li>
          <li>The same person can’t do both steps while maker-checker is on. With it off, the Super Admin can <b>Verify & approve</b> in one click. Billing wallet money only pays orders and can never be withdrawn.</li>
        </ol>
      </details>
      <div className="mb-5 grid gap-4 sm:grid-cols-3">
        <StatCard label="Waiting for Finance" value={data?.counts.SUBMITTED ?? 0} sub={inr(data?.amounts.SUBMITTED, 2)} tone="gold" />
        <StatCard label="Waiting for step 2 (approval)" value={data?.counts.FINANCE_VERIFIED ?? 0} sub={inr(data?.amounts.FINANCE_VERIFIED, 2)} tone="plum" />
        <StatCard label="Approved (in Billing wallets)" value={inr(data?.amounts.APPROVED, 2)} sub={`${data?.counts.APPROVED ?? 0} request(s)`} />
      </div>
      {data && (mc
        ? <div className="mb-4"><Callout tone="info">Maker-checker is on: the admin who verified a payment (step 1) cannot give the final approval (step 2).</Callout></div>
        : <div className="mb-4"><Callout tone="warn">Maker-checker is off: the Super Admin may verify and approve the same request, or approve a waiting request in one click.</Callout></div>)}
      <div className="mb-4 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <Tabs value={status} onChange={(v) => { setStatus(v); setPage(1); }} tabs={[
          { value: 'SUBMITTED', label: 'Waiting for Finance', count: data?.counts.SUBMITTED },
          { value: 'FINANCE_VERIFIED', label: 'Verified · waiting for approval', count: data?.counts.FINANCE_VERIFIED },
          { value: 'APPROVED', label: 'Approved', count: data?.counts.APPROVED },
          { value: 'REJECTED', label: 'Rejected', count: data?.counts.REJECTED },
          { value: 'CANCELLED', label: 'Cancelled', count: data?.counts.CANCELLED },
        ]} />
        <div className="grid gap-2 sm:grid-cols-[1fr_150px_150px] lg:w-[560px]">
          <div className="relative"><Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" /><Input className="pl-9" placeholder="ID, name or UTR" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} /></div>
          <Input type="date" value={from} max={to || undefined} onChange={(e) => { setFrom(e.target.value); setPage(1); }} aria-label="From date" />
          <Input type="date" value={to} min={from || undefined} onChange={(e) => { setTo(e.target.value); setPage(1); }} aria-label="To date" />
        </div>
      </div>
      <Card noPad>
        <DataTable loading={isLoading} rows={data?.items} empty="No fund requests here" columns={[
          { key: 'createdAt', header: 'Requested', render: (r: any) => <div><p>{dateTime(r.createdAt)}</p><p className="text-xs text-slate-500">Paid on {date(r.paidOn)}</p><p className={`text-[11px] ${r.raisedByAdmin ? 'font-semibold text-brand-700' : 'text-slate-400'}`}>{r.raisedByAdmin ? `Raised by ${r.raisedByName}` : 'Raised by distributor'}</p></div> },
          { key: 'member', header: 'Distributor', render: (r: any) => <div><p className="font-semibold">{r.member.name}</p><p className="text-xs text-brand-700">{r.member.code}{r.member.mobile ? ` · ${r.member.mobile}` : ''}</p><p className="text-[11px] text-slate-500">Billing wallet {inr(r.member.billingBalance, 2)}</p></div> },
          { key: 'amount', header: 'Amount', align: 'right', render: (r: any) => <b>{inr(r.amount, 2)}</b> },
          { key: 'utr', header: 'Payment', render: (r: any) => <div><p className="font-mono text-xs">{r.utr}</p><p className="text-xs text-slate-500">{r.method.replace('_', ' ')}</p>{r.note && <p className="mt-0.5 max-w-[200px] text-xs italic text-slate-500">“{r.note}”</p>}</div> },
          { key: 'steps', header: 'Steps', render: (r: any) => (
            <div className="space-y-0.5 text-xs">
              <Badge status={r.status === 'FINANCE_VERIFIED' ? 'IN_PROGRESS' : r.status === 'SUBMITTED' ? 'PENDING' : r.status}>{r.status === 'FINANCE_VERIFIED' ? 'Verified' : r.status.toLowerCase()}</Badge>
              {r.financeByName && <p className="text-slate-500">1 · {r.financeByName}{r.financeBy === me ? ' (you)' : ''}</p>}
              {r.approvedByName && <p className="text-slate-500">2 · {r.approvedByName}</p>}
              {r.rejectReason && <p className="text-red-600">{r.rejectedByName}: {r.rejectReason}</p>}
            </div>
          ) },
          { key: 'a', header: '', align: 'right', render: (r: any) => (
            <div className="flex flex-wrap justify-end gap-1">
              {r.hasProof ? <Button size="sm" variant="ghost" icon={<ImageIcon className="h-4 w-4" />} onClick={() => openAuthed(`/admin/fund-requests/${r.id}/proof`)}>Proof</Button> : <span className="self-center text-xs text-slate-400">No proof</span>}
              {r.status === 'APPROVED' && <Button size="sm" variant="ghost" icon={<FileText className="h-4 w-4" />} onClick={() => openAuthed(`/admin/fund-requests/${r.id}/receipt`)}>{r.receiptNo}</Button>}
              {canVerify(r) && <Button size="sm" variant="secondary" icon={<BadgeCheck className="h-4 w-4" />} onClick={() => setAct({ kind: 'verify', r })}>Verify</Button>}
              {canApprove(r) && <Button size="sm" icon={<CheckCheck className="h-4 w-4" />} onClick={() => setAct({ kind: 'approve', r })}>{r.status === 'SUBMITTED' ? 'Verify & approve' : 'Approve'}</Button>}
              {canReject(r) && <Button size="sm" variant="ghost" icon={<XCircle className="h-4 w-4" />} onClick={() => { setReason(''); setAct({ kind: 'reject', r }); }}>Reject</Button>}
              {r.status === 'FINANCE_VERIFIED' && !canApprove(r) && <span className="max-w-[150px] text-right text-xs text-amber-700">{waitingFor(r)}</span>}
            </div>
          ) },
        ]} />
        {data && <Pagination page={page} pageSize={data.pageSize} total={data.total} onChange={setPage} />}
      </Card>

      <RaiseFundModal open={raise} onClose={() => setRaise(false)} />
      <Modal open={!!act} onClose={() => setAct(null)} size="sm"
        title={act?.kind === 'verify' ? 'Step 1 · Verify payment' : act?.kind === 'approve' ? 'Step 2 · Approve and add to Billing wallet' : 'Reject fund request'}
        footer={<><Button variant="ghost" onClick={() => setAct(null)}>Cancel</Button>
          <Button variant={act?.kind === 'reject' ? 'danger' : undefined} loading={busy === 'act'} disabled={act?.kind === 'reject' && reason.trim().length < 5} onClick={go}>
            {act?.kind === 'verify' ? 'Money received — verify' : act?.kind === 'approve' ? `Add ${inr(act?.r.amount, 2)}` : 'Reject'}
          </Button></>}>
        {act && (
          <div className="space-y-3 text-sm">
            <p><b>{act.r.member.name}</b> ({act.r.member.code}) · <b>{inr(act.r.amount, 2)}</b> by {act.r.method.replace('_', ' ')} · UTR <span className="font-mono">{act.r.utr}</span> · paid on {date(act.r.paidOn)}</p>
            {act.r.hasProof ? <Button size="sm" variant="outline" icon={<ImageIcon className="h-4 w-4" />} onClick={() => openAuthed(`/admin/fund-requests/${act.r.id}/proof`)}>Open payment proof</Button> : <p className="text-xs text-amber-700">No proof uploaded (raised by {act.r.raisedByName}).</p>}
            {act.kind === 'verify' && <p className="text-slate-600">Confirm that exactly this amount with this UTR reached the company bank account. The money is added only after the Super Admin's final approval.</p>}
            {act.kind === 'approve' && <p className="text-slate-600">The money goes into the <b>Billing wallet</b> (orders only, cannot be withdrawn) and a numbered Fund Receipt opens. This can't be undone.</p>}
            {act.kind === 'reject' && <Field label="Reason *" hint="At least 5 characters — the member sees this"><Textarea value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} /></Field>}
          </div>
        )}
      </Modal>
    </div>
  );
}
