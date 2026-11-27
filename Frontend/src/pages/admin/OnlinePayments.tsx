import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CreditCard, Download, RefreshCw, Search, Undo2 } from 'lucide-react';
import { get, openAuthed, post } from '@/api/client';
import { useAuth } from '@/auth/AuthContext';
import { Badge, Button, Callout, Card, DataTable, Field, Input, Modal, PageHeader, Pagination, Select, Tabs, Textarea } from '@/components/ui';
import { dateTime, inr } from '@/lib/format';
import { useAction } from '@/lib/hooks';

/** Admin → Finance → Online payments (Super Admin + Finance) */
export default function OnlinePayments() {
  const [tab, setTab] = useState<'all' | 'check' | 'refunds'>('all');
  const { data: head } = useQuery({ queryKey: ['online-payments', 'head'], queryFn: () => get('/admin/payments', { pageSize: 1 }) });
  const { data: waiting } = useQuery({ queryKey: ['online-refunds', 'PENDING'], queryFn: () => get<any[]>('/admin/payments/refunds', { status: 'PENDING' }) });
  return (
    <div>
      <PageHeader icon={<CreditCard className="h-5 w-5" />} title="Online payments" subtitle="Members' “Pay now” through Razorpay — payments, money to give back, and refund approvals" />
      {head?.demoOn && <div className="mb-4"><Callout tone="danger" title="Demo payments are ON">Members' “Pay now” marks orders paid <b>without taking any money</b>. Those orders show payment “Demo” in Admin → Orders — check them. Switch to Razorpay (PAYMENT_GATEWAY=razorpay, the keys, DEMO_PAYMENTS=false) for real online payment.</Callout></div>}
      {head && !head.gatewayOn && !head.demoOn && <div className="mb-4"><Callout tone="warn" title="Online payment is not switched on">Set PAYMENT_GATEWAY=razorpay and the Razorpay keys on the server (Render → Environment). Until then members pay from their Billing wallet.</Callout></div>}
      <Tabs value={tab} onChange={setTab} tabs={[{ value: 'all', label: 'All online payments' }, { value: 'check', label: 'To check / refund', count: head?.toCheck }, { value: 'refunds', label: 'Refund approvals', count: waiting?.length }]} />
      {tab === 'refunds' ? <Refunds /> : <PaymentList toCheck={tab === 'check'} />}
    </div>
  );
}

function PaymentList({ toCheck }: { toCheck: boolean }) {
  const [f, setF] = useState({ status: '', from: '', to: '', q: '' });
  const [page, setPage] = useState(1);
  useEffect(() => setPage(1), [f, toCheck]);
  const [refund, setRefund] = useState<any>(null);
  const [why, setWhy] = useState('');
  const { busy, run } = useAction();
  const params = { status: toCheck ? undefined : f.status || undefined, toCheck: toCheck || undefined, from: f.from || undefined, to: f.to || undefined, q: f.q.trim() || undefined };
  const { data, isLoading } = useQuery({ queryKey: ['online-payments', params, page], queryFn: () => get('/admin/payments', { ...params, page }) });
  const check = (id: string) => run(`c${id}`, () => post(`/admin/payments/${id}/check`), { success: 'Checked with Razorpay', invalidate: ['online-payments'] });
  const askRefund = () => run('rf', () => post(`/admin/payments/${refund.id}/refund`, { reason: why.trim() }), { success: 'Refund request sent — a second person must approve it', invalidate: ['online-payments', 'online-refunds'] }).then((r) => { if (r) { setRefund(null); setWhy(''); } });
  const csv = () => {
    const u = new URLSearchParams({ format: 'csv' });
    Object.entries(params).forEach(([k, v]) => v && u.set(k, String(v)));
    openAuthed(`/admin/payments?${u}`, 'online-payments.csv');
  };
  return (
    <div className="space-y-4">
      {toCheck && <Callout tone="info">Money that was received but could not pay its order (the order was cancelled first, paid another way, paid twice, or the amount did not match), and online payments of approved returns. Refund it to the card / UPI — a second staff member approves.</Callout>}
      <Card>
        <div className="grid gap-2 md:grid-cols-[1fr_170px_150px_150px_auto]">
          <div className="relative"><Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" /><Input className="pl-9" placeholder="Order no, distributor ID or Razorpay id" value={f.q} onChange={(e) => setF({ ...f, q: e.target.value })} /></div>
          {!toCheck ? <Select value={f.status} placeholder="All statuses" onChange={(e) => setF({ ...f, status: e.target.value })} options={[{ value: 'CREATED', label: 'Started (not paid)' }, { value: 'SUCCESS', label: 'Paid' }, { value: 'FAILED', label: 'Failed' }, { value: 'REFUNDED', label: 'Refunded' }]} /> : <div />}
          <Input type="date" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} aria-label="From" />
          <Input type="date" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} aria-label="To" />
          <Button variant="outline" icon={<Download className="h-4 w-4" />} onClick={csv}>CSV</Button>
        </div>
      </Card>
      <Card noPad>
        <DataTable loading={isLoading} rows={data?.items} empty={toCheck ? 'Nothing to check' : 'No online payments yet'} columns={[
          { key: 'createdAt', header: 'Started', render: (r: any) => <span className="text-xs">{dateTime(r.createdAt)}</span> },
          { key: 'order', header: 'Order', render: (r: any) => <div><p className="font-semibold">{r.orderNo}</p><p className="text-xs text-slate-500">{r.name} · {r.code}</p></div> },
          { key: 'amount', header: 'Amount', align: 'right', render: (r: any) => <b>{inr(r.amount, 2)}</b> },
          { key: 'status', header: 'Status', render: (r: any) => <div><Badge status={r.status === 'CREATED' ? 'PENDING' : r.status}>{r.status === 'CREATED' ? 'Started' : r.status === 'SUCCESS' ? (r.needsRefund ? 'Received – to refund' : 'Paid') : r.status.toLowerCase()}</Badge>{r.refundedTo === 'BILLING_WALLET' && <p className="text-[11px] text-slate-500">to Billing wallet</p>}</div> },
          { key: 'ids', header: 'Razorpay', render: (r: any) => <div className="text-[11px] text-slate-500"><p>{r.gatewayOrderId}</p>{r.paymentId && <p>{r.paymentId}{r.method ? ` · ${r.method}` : ''}</p>}{r.refund?.id && <p>Refund {r.refund.id}</p>}</div> },
          { key: 'note', header: 'Note', className: 'max-w-xs whitespace-normal', render: (r: any) => <span className="text-xs">{r.refundReason ?? r.lastError ?? (r.invoiceNo ? `Invoice ${r.invoiceNo}` : '')}</span> },
          { key: 'a', header: '', align: 'right', render: (r: any) => <div className="flex justify-end gap-1">
            {['CREATED', 'FAILED'].includes(r.status) && <Button size="sm" variant="ghost" loading={busy === `c${r.id}`} icon={<RefreshCw className="h-4 w-4" />} onClick={() => check(r.id)}>Check with Razorpay</Button>}
            {r.needsRefund && r.status === 'SUCCESS' && (r.refundRequestId ? <Badge status="PENDING">Refund waiting for approval</Badge> : <Button size="sm" variant="secondary" icon={<Undo2 className="h-4 w-4" />} onClick={() => { setWhy(r.refundReason ?? ''); setRefund(r); }}>Refund</Button>)}
          </div> },
        ]} />
        {data && <Pagination page={page} pageSize={data.pageSize} total={data.total} onChange={setPage} />}
      </Card>
      <Modal open={!!refund} onClose={() => setRefund(null)} title={`Refund ${inr(refund?.amount, 2)}?`} size="sm"
        footer={<><Button variant="ghost" onClick={() => setRefund(null)}>Cancel</Button><Button loading={busy === 'rf'} disabled={why.trim().length < 5} onClick={askRefund}>Ask for refund</Button></>}>
        <p className="mb-3 text-sm text-slate-600">Order {refund?.orderNo} · {refund?.name} ({refund?.code}). The money goes back to the card / UPI it came from after a <b>second staff member</b> approves.</p>
        <Field label="Reason *"><Textarea value={why} maxLength={300} onChange={(e) => setWhy(e.target.value)} /></Field>
      </Modal>
    </div>
  );
}

function Refunds() {
  const [status, setStatus] = useState<'PENDING' | 'APPROVED' | 'REJECTED'>('PENDING');
  const { data, isLoading } = useQuery({ queryKey: ['online-refunds', status], queryFn: () => get<any[]>('/admin/payments/refunds', { status }) });
  const { user } = useAuth();
  const { busy, run } = useAction();
  const [reject, setReject] = useState<any>(null);
  const [why, setWhy] = useState('');
  const approve = (r: any) => {
    if (!confirm(`Refund ${inr(r.payment?.amount, 2)} to ${r.payment?.name} now? The money is sent back through Razorpay.`)) return;
    run(r.id, () => post(`/admin/payments/refunds/${r.id}/decision`, { approve: true }), { success: 'Refunded through Razorpay', invalidate: ['online-refunds', 'online-payments'] });
  };
  const doReject = () => run('rj', () => post(`/admin/payments/refunds/${reject.id}/decision`, { approve: false, reason: why.trim() }), { success: 'Refund request rejected', invalidate: ['online-refunds', 'online-payments'] }).then((r) => { if (r) { setReject(null); setWhy(''); } });
  return (
    <div>
      <Tabs value={status} onChange={setStatus} tabs={[{ value: 'PENDING', label: 'Waiting' }, { value: 'APPROVED', label: 'Refunded' }, { value: 'REJECTED', label: 'Rejected' }]} />
      <Card noPad>
        <DataTable loading={isLoading} rows={data} empty="No refund requests" columns={[
          { key: 'createdAt', header: 'Asked', render: (r: any) => <div className="text-xs"><p>{dateTime(r.createdAt)}</p><p className="text-slate-500">by {r.requestedByName}</p></div> },
          { key: 'order', header: 'Order', render: (r: any) => <div><p className="font-semibold">{r.payload?.orderNo}</p><p className="text-xs text-slate-500">{r.payment?.name} · {r.payment?.code}</p></div> },
          { key: 'amount', header: 'Amount', align: 'right', render: (r: any) => <b>{inr(r.payload?.amount, 2)}</b> },
          { key: 'reason', header: 'Reason', className: 'max-w-xs whitespace-normal', render: (r: any) => <span className="text-xs">{r.payload?.reason}{r.reason && <span className="block text-red-600">Rejected: {r.reason}</span>}</span> },
          { key: 'a', header: '', align: 'right', render: (r: any) => r.status === 'PENDING' && (r.requestedBy === user?.id
            ? <span className="text-xs text-slate-500">Another staff member must approve</span>
            : <div className="flex justify-end gap-1"><Button size="sm" loading={busy === r.id} onClick={() => approve(r)}>Approve & refund</Button><Button size="sm" variant="ghost" onClick={() => { setWhy(''); setReject(r); }}>Reject</Button></div>) },
        ]} />
      </Card>
      <Modal open={!!reject} onClose={() => setReject(null)} title="Reject this refund?" size="sm"
        footer={<><Button variant="ghost" onClick={() => setReject(null)}>Back</Button><Button variant="danger" loading={busy === 'rj'} disabled={why.trim().length < 5} onClick={doReject}>Reject</Button></>}>
        <Field label="Reason *" hint="At least 5 characters"><Textarea value={why} maxLength={300} onChange={(e) => setWhy(e.target.value)} /></Field>
      </Modal>
    </div>
  );
}
