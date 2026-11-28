import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ArrowDownToLine, FileText, Landmark, PlusCircle, Wallet as WalletIcon, WalletCards, XCircle } from 'lucide-react';
import { get, openAuthed, post } from '@/api/client';
import { IncomeToBillingModal } from '@/components/IncomeToBilling';
import { Badge, Button, Callout, Card, DataTable, Field, Input, Modal, PageHeader, Pagination, StatCard, Tabs } from '@/components/ui';
import { dateTime, inr, num, titleCase } from '@/lib/format';
import { useAction } from '@/lib/hooks';

/**
 * Two wallets:
 *  - Income wallet  — closing income. Can be withdrawn to the verified bank account (TDS + admin charge).
 *  - Billing wallet — admin credits + added funds. Only for your own orders; can never be withdrawn.
 */
export default function Wallet() {
  const [moveOpen, setMoveOpen] = useState(false);
  const [tab, setTab] = useState<'ledger' | 'withdrawals'>('ledger');
  const [kind, setKind] = useState<'' | 'INCOME' | 'BILLING'>('');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [amount, setAmount] = useState('');
  const [cancel, setCancel] = useState<any>(null);
  const { data: w, isLoading } = useQuery({ queryKey: ['wallet', page, kind], queryFn: () => get('/finance/wallet', { page, kind: kind || undefined }) });
  const { data: wd } = useQuery({ queryKey: ['withdrawals', page], queryFn: () => get('/finance/withdrawals', { page }), enabled: tab === 'withdrawals' });
  const { busy, run } = useAction();

  const income = num(w?.wallet.balance);
  const billing = num(w?.wallet.billingBalance);
  const gross = num(amount);
  const tds = Math.round(gross * num(w?.rules.tdsPercent)) / 100;
  const adm = Math.round(gross * num(w?.rules.adminChargePercent)) / 100;
  const net = Math.max(0, gross - tds - adm);
  const blocked = w && (w.memberStatus === 'BLOCKED' || w.memberStatus === 'TERMINATED');
  const why = !w ? null
    : blocked ? `Your ID is ${String(w.memberStatus).toLowerCase()}.`
    : w.wallet.onHold ? 'Your wallet is on hold — contact support.'
    : w.kycStatus !== 'APPROVED' ? <>Your KYC must be approved. <Link className="link" to="/app/kyc">Complete KYC →</Link></>
    : !w.bank ? <>Add your bank account in <Link className="link" to="/app/profile">Profile</Link>.</>
    : !w.bank.verified ? 'Your bank account is waiting for verification. Payouts go only to a verified account.'
    : w.openWithdrawal ? `You already have a withdrawal of ${inr(w.openWithdrawal.gross, 2)} in progress (${titleCase(w.openWithdrawal.status)}).`
    : null;
  const amtErr = !amount ? null
    : !/^\d+(\.\d{1,2})?$/.test(amount) ? 'At most 2 decimals'
    : gross <= 0 ? 'More than ₹0'
    : gross < num(w?.rules.minAmount) ? `Minimum ${inr(w?.rules.minAmount)}`
    : w?.rules.maxAmount && gross > num(w.rules.maxAmount) ? `Maximum ${inr(w.rules.maxAmount)} per withdrawal`
    : gross > income ? `Your Income wallet has ${inr(income, 2)}` : null;
  const submit = () => run('wd', () => post('/finance/withdrawals', { amount: gross }), { success: 'Withdrawal requested', invalidate: ['wallet', 'withdrawals', 'dashboard'] })
    .then((r) => { if (r) { setConfirm(false); setOpen(false); setAmount(''); setTab('withdrawals'); } });

  return (
    <div>
      <PageHeader icon={<WalletIcon className="h-5 w-5" />} title="Wallet & payouts" subtitle="Income can be withdrawn to your verified bank account. Billing wallet money is for your orders only."
        actions={<>
          <Link to="/app/add-fund"><Button variant="outline" icon={<PlusCircle className="h-4 w-4" />}>Add fund</Button></Link>
          <Button variant="outline" disabled={!w || income <= 0} onClick={() => setMoveOpen(true)}>Use for shopping →</Button>
          <Button icon={<ArrowDownToLine className="h-4 w-4" />} disabled={!w || !!why} onClick={() => setOpen(true)}>Withdraw</Button>
        </>} />
      {why && <div className="mb-5"><Callout tone="warn" title="Withdrawal not available right now">{why}</Callout></div>}
      <div className="mb-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard label="Income wallet — can be withdrawn" value={inr(income, 2)} sub="Closing income" icon={<WalletIcon className="h-5 w-5" />} />
        <StatCard label="Billing wallet — for orders only" value={inr(billing, 2)} sub="Cannot be withdrawn" tone="plum" icon={<WalletCards className="h-5 w-5" />} />
        <StatCard label="Withdrawal limits" value={`${inr(w?.rules.minAmount)} – ${inr(w?.rules.maxAmount)}`} sub={w?.rules.allowedDays ? `Allowed on ${w.rules.allowedDays.join(', ')}` : 'Any day · one request at a time'} tone="gold" icon={<ArrowDownToLine className="h-5 w-5" />} />
        <StatCard label="Payout account" value={w?.bank ? `•••• ${w.bank.accountLast4}` : 'Not added'} sub={w?.bank ? `${w.bank.bankName ? w.bank.bankName + ' · ' : ''}${w.bank.ifsc} · ${w.bank.verified ? 'Verified' : 'Pending verification'}` : undefined} tone="blue" icon={<Landmark className="h-5 w-5" />} />
      </div>
      <Tabs value={tab} onChange={(v) => { setTab(v); setPage(1); }} tabs={[{ value: 'ledger', label: 'Wallet ledger' }, { value: 'withdrawals', label: 'Withdrawals' }]} />
      <Card noPad>
        {tab === 'ledger' ? (
          <>
            <div className="flex gap-2 border-b border-slate-100 px-4 py-3">
              {([['', 'Both wallets'], ['INCOME', 'Income wallet'], ['BILLING', 'Billing wallet']] as const).map(([v, l]) => (
                <button key={v} onClick={() => { setKind(v); setPage(1); }} className={`rounded-full px-3 py-1 text-xs font-semibold ${kind === v ? 'bg-brand-700 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>{l}</button>
              ))}
            </div>
            <DataTable loading={isLoading} rows={w?.items} empty="No entries yet" columns={[
              { key: 'createdAt', header: 'Date', render: (r: any) => dateTime(r.createdAt) },
              { key: 'kind', header: 'Wallet', render: (r: any) => <Badge status={r.kind === 'BILLING' ? 'IN_PROGRESS' : 'ACTIVE'}>{r.kind === 'BILLING' ? 'Billing' : 'Income'}</Badge> },
              { key: 'type', header: 'Entry', render: (r: any) => <Badge status={r.type} /> },
              { key: 'what', header: 'Details', render: (r: any) => r.adjustmentId ? (
                // admin wallet adjustment: "Admin credit" / "Admin debit" with the reason and its credit / debit note
                <div><p className="font-semibold">{r.label}</p><p className="text-xs text-slate-600">{r.reason}</p>
                  {r.noteNo && <button type="button" onClick={() => openAuthed(`/finance/wallet-adjustments/${r.adjustmentId}/note`)} className="mt-0.5 inline-flex items-center gap-1 text-xs font-semibold text-brand-700 hover:underline"><FileText className="h-3.5 w-3.5" />{r.type === 'CREDIT' ? 'Credit note' : 'Debit note'} {r.noteNo}</button>}</div>
              ) : <div><p className="font-semibold">{r.incomeType ? titleCase(r.incomeType) : r.label ?? titleCase(r.refType)}</p><p className="text-xs text-slate-500">{r.note}</p></div> },
              { key: 'amount', header: 'Amount', align: 'right', render: (r: any) => <b className={r.type === 'CREDIT' ? 'text-brand-700' : ''}>{r.type === 'CREDIT' ? '+' : '−'}{inr(r.amount, 2)}</b> },
              { key: 'balanceAfter', header: 'Balance after', align: 'right', render: (r: any) => <span>{inr(r.balanceAfter, 2)}<span className="block text-[10px] text-slate-400">{r.kind === 'BILLING' ? 'billing' : 'income'}</span></span> },
            ]} />
            {w && <Pagination page={page} pageSize={w.pageSize} total={w.total} onChange={setPage} />}
          </>
        ) : (
          <>
            <DataTable rows={wd?.items} empty="No withdrawals yet" columns={[
              { key: 'createdAt', header: 'Requested', render: (r: any) => dateTime(r.createdAt) },
              { key: 'gross', header: 'Amount', align: 'right', render: (r: any) => inr(r.gross, 2) },
              { key: 'tds', header: 'TDS', align: 'right', render: (r: any) => inr(r.tds, 2) },
              { key: 'adminCharge', header: 'Admin', align: 'right', render: (r: any) => inr(r.adminCharge, 2) },
              { key: 'net', header: 'Net paid', align: 'right', render: (r: any) => <b>{inr(r.net, 2)}</b> },
              { key: 'status', header: 'Status', render: (r: any) => <div><Badge status={r.status} />{r.rejectReason && r.status === 'REJECTED' && <p className="mt-1 max-w-[220px] text-xs text-red-600">{r.rejectReason}</p>}</div> },
              { key: 'utr', header: 'Bank UTR', render: (r: any) => r.utr ?? '—' },
              { key: 'a', header: '', align: 'right', render: (r: any) => (
                r.status === 'REQUESTED' ? <Button size="sm" variant="ghost" icon={<XCircle className="h-4 w-4" />} onClick={() => setCancel(r)}>Cancel</Button>
                : r.status === 'PAID' ? <Button size="sm" variant="ghost" icon={<FileText className="h-4 w-4" />} onClick={() => openAuthed(`/finance/withdrawals/${r.id}/slip`)}>Payout slip</Button> : null
              ) },
            ]} />
            {wd && <Pagination page={page} pageSize={wd.pageSize} total={wd.total} onChange={setPage} />}
          </>
        )}
      </Card>

      <IncomeToBillingModal open={moveOpen} onClose={() => setMoveOpen(false)} />
      <Modal open={open && !confirm} onClose={() => setOpen(false)} title="Withdraw to bank" size="sm"
        footer={<><Button variant="ghost" onClick={() => setOpen(false)}>Cancel</Button><Button disabled={!amount || !!amtErr} onClick={() => setConfirm(true)}>Review</Button></>}>
        <Field label="Amount (₹)" error={amtErr ?? undefined} hint={`Income wallet ${inr(income, 2)} · minimum ${inr(w?.rules.minAmount)} · maximum ${inr(w?.rules.maxAmount)}`}>
          <Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))} autoFocus />
        </Field>
        <p className="mt-2 text-xs text-slate-500">Only the Income wallet can be withdrawn. Your Billing wallet ({inr(billing, 2)}) is for orders only.</p>
      </Modal>
      <Modal open={open && confirm} onClose={() => setConfirm(false)} title="Confirm withdrawal" size="sm"
        footer={<><Button variant="ghost" onClick={() => setConfirm(false)}>Back</Button><Button loading={busy === 'wd'} onClick={submit}>Request {inr(net, 2)} to bank</Button></>}>
        <div className="space-y-1 rounded-xl bg-slate-50 p-3 text-sm">
          <div className="flex justify-between"><span className="text-slate-500">Amount from Income wallet</span><b>{inr(gross, 2)}</b></div>
          <div className="flex justify-between"><span className="text-slate-500">TDS ({w?.rules.tdsPercent ?? 0}%)</span><span>− {inr(tds, 2)}</span></div>
          <div className="flex justify-between"><span className="text-slate-500">Admin charge ({w?.rules.adminChargePercent ?? 0}%)</span><span>− {inr(adm, 2)}</span></div>
          <div className="flex justify-between border-t border-slate-200 pt-1 text-base font-bold"><span>Net to your bank</span><span>{inr(net, 2)}</span></div>
          <div className="flex justify-between pt-1 text-xs text-slate-500"><span>Bank</span><span>{w?.bank?.bankName ?? '—'} · •••• {w?.bank?.accountLast4}</span></div>
        </div>
        <p className="mt-3 text-xs text-slate-500">The amount leaves your Income wallet now. You can cancel while the request is still new; if Finance rejects it, the money comes back.</p>
      </Modal>
      <Modal open={!!cancel} onClose={() => setCancel(null)} title="Cancel withdrawal?" size="sm"
        footer={<><Button variant="ghost" onClick={() => setCancel(null)}>Keep</Button><Button variant="danger" loading={busy === 'cx'} onClick={() => run('cx', () => post(`/finance/withdrawals/${cancel.id}/cancel`), { success: 'Withdrawal cancelled — money back in your Income wallet', invalidate: ['wallet', 'withdrawals'] }).then((r) => r && setCancel(null))}>Cancel withdrawal</Button></>}>
        <p className="text-sm text-slate-600">{inr(cancel?.gross, 2)} goes back to your Income wallet.</p>
      </Modal>
    </div>
  );
}
