import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Building2, Copy, FileText, Image as ImageIcon, PlusCircle, Upload, WalletCards, XCircle } from 'lucide-react';
import { api, get, openAuthed, post } from '@/api/client';
import { Badge, Button, Callout, Card, DataTable, Field, Input, Modal, PageHeader, Pagination, Select, StatCard, Textarea, useToast } from '@/components/ui';
import { date, dateTime, inr } from '@/lib/format';
import { useAction } from '@/lib/hooks';

const METHODS = [
  { value: 'UPI', label: 'UPI' },
  { value: 'NEFT', label: 'NEFT' },
  { value: 'IMPS', label: 'IMPS' },
  { value: 'RTGS', label: 'RTGS' },
  { value: 'CASH_DEPOSIT', label: 'Cash deposit at bank' },
];
const STEP: Record<string, string> = {
  SUBMITTED: 'Waiting for Finance',
  FINANCE_VERIFIED: 'Verified by Finance · waiting for final approval',
  APPROVED: 'Approved · added to Billing wallet',
  REJECTED: 'Rejected',
  CANCELLED: 'Cancelled by you',
};
const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

/** Member › Add Fund: pay the company, then ask for that money in the Billing wallet (Finance verifies, Super Admin approves). */
export default function AddFund() {
  const [page, setPage] = useState(1);
  const { data, isLoading } = useQuery({ queryKey: ['funds', page], queryFn: () => get('/finance/funds', { page }) });
  const [open, setOpen] = useState(false);
  const [cancel, setCancel] = useState<any>(null);
  const { busy, run } = useAction();
  const toast = useToast();
  const acc = data?.companyAccount;
  const copy = (v: string) => navigator.clipboard?.writeText(v).then(() => toast.success('Copied'));
  const canAdd = data && data.rules.openNow < data.rules.maxOpen;

  return (
    <div>
      <PageHeader icon={<WalletCards className="h-5 w-5" />} title="Add fund" subtitle="Pay the company, then add that money to your Billing wallet to buy products"
        actions={<Button icon={<PlusCircle className="h-4 w-4" />} disabled={!canAdd} onClick={() => setOpen(true)}>Add fund</Button>} />

      <div className="mb-5"><Callout tone="warn">{data?.rules.text ?? 'Billing wallet money can only be used to buy Navarth Wellness products and cannot be withdrawn or transferred.'}</Callout></div>

      <div className="mb-6 grid gap-4 lg:grid-cols-[280px_1fr]">
        <StatCard label="Billing wallet" value={inr(data?.billingBalance, 2)} sub="For your orders only · cannot be withdrawn" icon={<WalletCards className="h-5 w-5" />} />
        <Card title={<span className="flex items-center gap-2"><Building2 className="h-4 w-4" /> Pay to this company account</span>}>
          {!acc ? <p className="text-sm text-slate-500">Loading…</p> : !acc.accountNumber && !acc.upiId ? (
            <p className="text-sm text-amber-700">The company account is not set yet. Please contact support before paying.</p>
          ) : (
            <div className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
              {([['Account name', acc.accountName], ['Bank', acc.bankName], ['Account number', acc.accountNumber], ['IFSC', acc.ifsc], ['UPI ID', acc.upiId]] as [string, string][])
                .filter(([, v]) => v).map(([k, v]) => (
                  <div key={k} className="flex items-center justify-between gap-2 rounded-lg bg-slate-50 px-3 py-2">
                    <span><span className="block text-xs text-slate-500">{k}</span><b>{v}</b></span>
                    <button type="button" onClick={() => copy(v)} className="text-slate-400 hover:text-brand-700" aria-label={`Copy ${k}`}><Copy className="h-4 w-4" /></button>
                  </div>
                ))}
              {acc.note && <p className="text-xs text-slate-500 sm:col-span-2">{acc.note}</p>}
            </div>
          )}
        </Card>
      </div>

      <Card noPad title="My fund requests" subtitle={data ? `Step 1: Finance checks the money arrived · Step 2: final approval · ${data.rules.openNow} of ${data.rules.maxOpen} open` : undefined}>
        <DataTable loading={isLoading} rows={data?.items} empty="No fund requests yet" columns={[
          { key: 'createdAt', header: 'Requested', render: (r: any) => <div><p>{dateTime(r.createdAt)}</p><p className="text-xs text-slate-500">Paid on {date(r.paidOn)}</p>{r.raisedByAdmin && <p className="text-[11px] font-semibold text-brand-700">Added by the office</p>}</div> },
          { key: 'amount', header: 'Amount', align: 'right', render: (r: any) => <b>{inr(r.amount, 2)}</b> },
          { key: 'utr', header: 'Payment', render: (r: any) => <div><p className="font-mono text-xs">{r.utr}</p><p className="text-xs text-slate-500">{METHODS.find((x) => x.value === r.method)?.label}</p></div> },
          { key: 'status', header: 'Status', render: (r: any) => <div><Badge status={r.status === 'FINANCE_VERIFIED' ? 'IN_PROGRESS' : r.status === 'SUBMITTED' ? 'PENDING' : r.status}>{STEP[r.status]}</Badge>{r.rejectReason && <p className="mt-1 text-xs text-red-600">{r.rejectReason}</p>}</div> },
          { key: 'a', header: '', align: 'right', render: (r: any) => (
            <div className="flex justify-end gap-1">
              {r.hasProof && <Button size="sm" variant="ghost" icon={<ImageIcon className="h-4 w-4" />} onClick={() => openAuthed(`/finance/funds/${r.id}/proof`)}>Proof</Button>}
              {r.status === 'APPROVED' && <Button size="sm" variant="secondary" icon={<FileText className="h-4 w-4" />} onClick={() => openAuthed(`/finance/funds/${r.id}/receipt`)}>{r.receiptNo}</Button>}
              {r.status === 'SUBMITTED' && <Button size="sm" variant="ghost" icon={<XCircle className="h-4 w-4" />} onClick={() => setCancel(r)}>Cancel</Button>}
            </div>
          ) },
        ]} />
        {data && <Pagination page={page} pageSize={data.pageSize} total={data.total} onChange={setPage} />}
      </Card>

      {open && data && <AddFundModal rules={data.rules} onClose={() => setOpen(false)} />}
      <Modal open={!!cancel} onClose={() => setCancel(null)} title="Cancel this request?" size="sm"
        footer={<><Button variant="ghost" onClick={() => setCancel(null)}>Keep</Button><Button variant="danger" loading={busy === 'c'} onClick={() => run('c', () => post(`/finance/funds/${cancel.id}/cancel`), { success: 'Request cancelled', invalidate: ['funds'] }).then((r) => r && setCancel(null))}>Cancel request</Button></>}>
        <p className="text-sm text-slate-600">{inr(cancel?.amount, 2)} · UTR {cancel?.utr}. Finance has not checked it yet. This UTR can't be used again.</p>
      </Modal>
    </div>
  );
}

function AddFundModal({ rules, onClose }: { rules: any; onClose: () => void }) {
  const [f, setF] = useState({ amount: '', method: 'UPI', utr: '', paidOn: istToday(), note: '' });
  const [file, setFile] = useState<File | null>(null);
  const { busy, run } = useAction();
  const amt = Number(f.amount);
  const today = istToday();
  const oldest = new Date(new Date(today).getTime() - rules.maxAgeDays * 86_400_000).toISOString().slice(0, 10);
  const utr = f.utr.replace(/\s+/g, '').toUpperCase();
  const errs = {
    amount: !f.amount ? null : !/^\d+(\.\d{1,2})?$/.test(f.amount) ? 'At most 2 decimals' : amt < rules.min || amt > rules.max ? `Between ${inr(rules.min)} and ${inr(rules.max)}` : null,
    utr: !f.utr ? null : !/^[A-Z0-9]{6,30}$/.test(utr) ? '6–30 letters or digits' : null,
    paidOn: !f.paidOn ? null : f.paidOn > today ? 'Cannot be in the future' : f.paidOn < oldest ? `Not older than ${rules.maxAgeDays} days` : null,
    file: file && file.size > 5 * 1024 * 1024 ? 'Max 5 MB' : file && !['image/jpeg', 'image/png', 'application/pdf'].includes(file.type) ? 'JPG, PNG or PDF only' : null,
  };
  const ok = f.amount && f.utr && f.paidOn && file && !Object.values(errs).some(Boolean);
  const submit = () => {
    const fd = new FormData();
    fd.append('amount', f.amount);
    fd.append('method', f.method);
    fd.append('utr', utr);
    fd.append('paidOn', f.paidOn);
    if (f.note.trim()) fd.append('note', f.note.trim());
    fd.append('file', file!);
    run('add', () => api.post('/finance/funds', fd), { success: 'Request sent. Finance will check your payment.', invalidate: ['funds'] }).then((r) => r && onClose());
  };
  return (
    <Modal open onClose={onClose} title="Add fund to Billing wallet"
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button loading={busy === 'add'} disabled={!ok} icon={<Upload className="h-4 w-4" />} onClick={submit}>Send for approval</Button></>}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Amount paid (₹) *" error={errs.amount ?? undefined} hint={`${inr(rules.min)} – ${inr(rules.max)}`}><Input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value.replace(/[^\d.]/g, '') })} autoFocus /></Field>
        <Field label="Paid by *"><Select value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })} options={METHODS} /></Field>
        <Field label="UTR / reference number *" error={errs.utr ?? undefined} hint="From your bank or UPI app. Each UTR can be used only once."><Input value={f.utr} maxLength={40} onChange={(e) => setF({ ...f, utr: e.target.value })} /></Field>
        <Field label="Date paid *" error={errs.paidOn ?? undefined}><Input type="date" value={f.paidOn} min={oldest} max={today} onChange={(e) => setF({ ...f, paidOn: e.target.value })} /></Field>
        <div className="sm:col-span-2"><Field label="Payment screenshot / receipt *" error={errs.file ?? undefined} hint="JPG, PNG or PDF, max 5 MB">
          <input type="file" accept="image/jpeg,image/png,application/pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} className="block w-full text-sm file:mr-3 file:rounded-lg file:border-0 file:bg-brand-50 file:px-3 file:py-2 file:font-semibold file:text-brand-700" />
        </Field></div>
        <div className="sm:col-span-2"><Field label="Note (optional)"><Textarea value={f.note} maxLength={300} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field></div>
      </div>
      <p className="mt-3 text-xs text-slate-500">Finance checks that the money reached the company account, then it gets a final approval. Only then is it added to your Billing wallet. {rules.text}</p>
    </Modal>
  );
}
