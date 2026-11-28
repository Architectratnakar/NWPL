import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, Download, FileText, Minus, Plus, Printer, Receipt, Search, Store, Trash2 } from 'lucide-react';
import { errMsg, get, openAuthed, post } from '@/api/client';
import { Badge, Button, Callout, Card, DataTable, Field, Input, KeyValue, Modal, PageHeader, Pagination, Select, Tabs, useToast } from '@/components/ui';
import { bv, dateTime, inr } from '@/lib/format';
import { emptyPay, MODE_LABEL, OfficePaymentFields, payBody, payProblem, type OfficeMode, type OfficePay } from '@/components/OfficePayment';

type BillType = 'JOINING' | 'UPGRADE' | 'REPURCHASE' | 'RETAIL';
const TYPE_LABEL: Record<BillType, string> = { JOINING: 'Joining', UPGRADE: 'Upgrade', REPURCHASE: 'Repurchase', RETAIL: 'Retail (no BV)' };
const TIER: Record<string, string> = { NONE: 'Not activated', BASIC: '40 BV', FULL: '100 BV' };
const newKey = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(16)}-0000-4000-8000-${Math.random().toString(16).slice(2, 14).padEnd(12, '0')}`);

/** Admin → Finance → Billing counter (Super Admin + Finance) */
export default function Billing() {
  const [tab, setTab] = useState<'new' | 'list'>('new');
  return (
    <div>
      <PageHeader icon={<Store className="h-5 w-5" />} title="Billing counter" subtitle="Bill a distributor at the office: joining, upgrade, repurchase or retail — paid, invoiced and printed in one step" />
      <Tabs value={tab} onChange={setTab} tabs={[{ value: 'new', label: 'New bill' }, { value: 'list', label: 'Office bills' }]} />
      {tab === 'new' ? <NewBill /> : <OfficeBills />}
    </div>
  );
}

function NewBill() {
  const toast = useToast();
  const [code, setCode] = useState('');
  const [member, setMember] = useState<any>(null);
  const [finding, setFinding] = useState(false);
  const [type, setType] = useState<BillType | ''>('');
  const [pkg, setPkg] = useState('');
  const [cart, setCart] = useState<{ productId: number; qty: number }[]>([]);
  const [search, setSearch] = useState('');
  const [delivery, setDelivery] = useState<'COUNTER' | 'COURIER'>('COUNTER');
  const [addr, setAddr] = useState({ name: '', phone: '', line1: '', city: '', state: '', pincode: '' });
  const [gstin, setGstin] = useState('');
  const [pay, setPay] = useState<OfficePay>(emptyPay());
  const [billKey, setBillKey] = useState(newKey());
  const [confirm, setConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState<any>(null);

  const { data: products } = useQuery({ queryKey: ['products'], queryFn: () => get<any[]>('/catalog/products') });
  const { data: packages } = useQuery({ queryKey: ['packages'], queryFn: () => get<any[]>('/catalog/packages') });

  const reset = () => {
    setCode(''); setMember(null); setType(''); setPkg(''); setCart([]); setSearch(''); setDelivery('COUNTER'); setGstin('');
    setAddr({ name: '', phone: '', line1: '', city: '', state: '', pincode: '' }); setPay(emptyPay()); setBillKey(newKey()); setDone(null);
  };
  const find = async () => {
    if (code.trim().length < 3) return;
    setFinding(true);
    try {
      const m = await get(`/admin/billing/member/${encodeURIComponent(code.trim().toUpperCase())}`);
      setMember(m); setType(''); setPkg(''); setCart([]);
      const a = m.address ?? {};
      setAddr({ name: m.name, phone: m.mobile, line1: a.line1 ?? '', city: a.city ?? '', state: a.state ?? '', pincode: a.pincode ?? '' });
    } catch (e) {
      setMember(null);
      toast.error(errMsg(e));
    } finally {
      setFinding(false);
    }
  };

  const isPkg = type === 'JOINING' || type === 'UPGRADE';
  const pkgOptions = (packages ?? []).filter((p) => (type === 'UPGRADE' ? p.isUpgrade : !p.isUpgrade));
  const body = member && type ? { distributorCode: member.code, type, packageCode: isPkg ? pkg || undefined : undefined, items: isPkg ? undefined : cart, deliveryState: delivery === 'COURIER' ? addr.state || undefined : undefined } : null;
  const ready = !!body && (isPkg ? !!pkg : cart.length > 0);
  const { data: quote, isFetching: quoting } = useQuery({ queryKey: ['bill-quote', body], queryFn: () => post('/admin/billing/quote', body), enabled: ready });

  const found = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return [];
    return (products ?? []).filter((p) => `${p.name} ${p.sku}`.toLowerCase().includes(q)).slice(0, 8);
  }, [search, products]);
  const add = (id: number) => { setCart((c) => (c.some((x) => x.productId === id) ? c.map((x) => (x.productId === id ? { ...x, qty: x.qty + 1 } : x)) : [...c, { productId: id, qty: 1 }])); setSearch(''); };
  const setQty = (id: number, qty: number) => setCart((c) => (qty < 1 ? c.filter((x) => x.productId !== id) : c.map((x) => (x.productId === id ? { ...x, qty: Math.min(qty, 999) } : x))));
  const prod = (id: number) => (products ?? []).find((p) => p.id === id);

  const total = Number(quote?.totals?.grandTotal ?? 0);
  const lowWallet = pay.mode === 'BILLING_WALLET' && Number(member?.billingBalance ?? 0) < total;
  const addrProblem = delivery === 'COURIER' && (!addr.line1.trim() || !addr.city.trim() || !addr.state.trim() || !/^\d{6}$/.test(addr.pincode)) ? 'Enter the courier address (address, city, state, 6-digit PIN)' : null;
  const gstinProblem = gstin && !/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin.toUpperCase()) ? 'The buyer GSTIN is not valid' : null;
  const problem = !member ? 'Find the distributor' : !type ? 'Choose the bill type' : !ready ? (isPkg ? 'Choose a package' : 'Add products') : quote?.warnings?.length ? quote.warnings[0] : payProblem(pay) ?? (lowWallet ? 'Not enough in the Billing wallet' : null) ?? addrProblem ?? gstinProblem;

  const create = async () => {
    setSaving(true);
    try {
      const r = await post('/admin/billing/bills', { ...body, billKey, payment: payBody(pay), delivery: { mode: delivery, address: delivery === 'COURIER' ? addr : undefined }, buyerGstin: gstin.trim().toUpperCase() || undefined });
      setDone(r);
      setConfirm(false);
      toast.success(r.duplicate ? `This bill was already made: ${r.order.invoiceNo}` : `Bill ${r.order.invoiceNo} created`);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setSaving(false);
    }
  };

  if (done) {
    const o = done.order;
    return (
      <Card>
        <div className="flex flex-col items-center gap-3 py-6 text-center">
          <CheckCircle2 className="h-12 w-12 text-brand-600" />
          <h2 className="text-xl font-bold">Invoice {o.invoiceNo}</h2>
          <p className="text-sm text-slate-600">{member?.name} ({member?.code}) · {inr(o.grandTotal)} · {bv(o.bvTotal)} BV · {o.status === 'DELIVERED' ? 'handed over at the counter' : 'to be sent by courier'}</p>
          {done.duplicate && <Callout tone="warn">This bill was already created by the first click — no second bill was made.</Callout>}
          <div className="flex flex-wrap justify-center gap-2">
            <Button icon={<Printer className="h-4 w-4" />} onClick={() => openAuthed(`/orders/${o.id}/invoice`)}>Print invoice (A4)</Button>
            <Button variant="outline" icon={<Receipt className="h-4 w-4" />} onClick={() => openAuthed(`/admin/billing/bills/${o.id}/receipt`)}>Print small receipt</Button>
            <Button variant="secondary" icon={<Plus className="h-4 w-4" />} onClick={reset}>New bill</Button>
          </div>
        </div>
      </Card>
    );
  }

  return (
    <div className="grid gap-5 xl:grid-cols-[1fr_400px]">
      <div className="space-y-5">
        <Card title="1. Distributor">
          <div className="flex gap-2">
            <Input className="max-w-xs uppercase" placeholder="Distributor ID, e.g. NW100849" value={code} onChange={(e) => setCode(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && find()} />
            <Button loading={finding} icon={<Search className="h-4 w-4" />} onClick={find}>Find</Button>
          </div>
          {member && (
            <div className="mt-4">
              {member.blocked && <div className="mb-3"><Callout tone="danger" title={`${member.code} is ${member.status.toLowerCase()}`}>This ID cannot be billed.</Callout></div>}
              <KeyValue cols={3} items={[
                ['Name', <b key="n">{member.name}</b>], ['Mobile', member.mobile], ['Status', <Badge key="s" status={member.status} />],
                ['Package', TIER[member.packageTier] ?? member.packageTier], ['Billing wallet', inr(member.billingBalance, 2)], ['KYC', <Badge key="k" status={member.kycStatus} />],
                ['State', member.state ?? '—'],
              ]} />
            </div>
          )}
        </Card>

        {member && !member.blocked && (
          <Card title="2. Bill type and items">
            <div className="mb-4 grid gap-2 sm:grid-cols-4">
              {member.types.map((t: { type: BillType; allowed: boolean; reason: string | null }) => (
                <button key={t.type} disabled={!t.allowed} onClick={() => { setType(t.type); setPkg(''); setCart([]); }}
                  className={`rounded-xl border p-3 text-left text-sm ${type === t.type ? 'border-brand-600 bg-brand-50' : 'border-slate-200'} ${t.allowed ? 'hover:border-brand-400' : 'cursor-not-allowed opacity-50'}`}>
                  <b>{TYPE_LABEL[t.type]}</b>{t.reason && <span className="block text-xs text-slate-500">{t.reason}</span>}
                </button>
              ))}
            </div>
            {isPkg && pkgOptions.length === 0 && <div className="mb-3"><Callout tone="warn" title={`No active ${type === 'UPGRADE' ? 'upgrade' : 'joining'} package`}>Go to <b>Admin → Products → Packages</b>, click <b>Edit</b> on the {type === 'UPGRADE' ? 'upgrade' : 'joining'} package (e.g. “Joining Package – 40 BV”), tick <b>Active</b>, check it has products or a price, and save. Then come back here.</Callout></div>}
            {isPkg && (
              <Field label="Package *">
                <Select value={pkg} placeholder="Choose a package" onChange={(e) => setPkg(e.target.value)} options={pkgOptions.map((p) => ({ value: p.code, label: `${p.name} · ${inr(p.price)} · ${bv(p.bv)} BV` }))} />
              </Field>
            )}
            {(type === 'REPURCHASE' || type === 'RETAIL') && (
              <div>
                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                  <Input className="pl-9" placeholder="Search product by name or SKU" value={search} onChange={(e) => setSearch(e.target.value)} />
                  {found.length > 0 && (
                    <div className="absolute z-10 mt-1 w-full overflow-hidden rounded-xl border border-slate-200 bg-white shadow-lg">
                      {found.map((p) => (
                        <button key={p.id} onClick={() => add(p.id)} className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-slate-50 disabled:opacity-50">
                          <span><b>{p.name}</b><span className="block text-xs text-slate-500">{p.sku} · MRP {inr(p.mrp)} · DP {inr(p.dp)} · {bv(p.bv)} BV</span></span>
                          <span className={`text-xs ${p.stock < 1 ? 'text-amber-600' : 'text-slate-500'}`}>{p.stock} in stock</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                {cart.length > 0 && (
                  <div className="mt-3 overflow-hidden rounded-xl border border-slate-200">
                    <table className="min-w-full text-sm">
                      <thead className="bg-slate-50"><tr><th className="th">Product</th><th className="th text-right">{type === 'RETAIL' ? 'MRP' : 'DP'}</th><th className="th text-center">Qty</th><th className="th text-right">Stock</th><th className="th" /></tr></thead>
                      <tbody className="divide-y divide-slate-100">
                        {cart.map((c) => { const p = prod(c.productId); return (
                          <tr key={c.productId}>
                            <td className="td"><b>{p?.name}</b><span className="block text-xs text-slate-500">{p?.sku}{type !== 'RETAIL' && ` · ${bv(p?.bv)} BV`}</span></td>
                            <td className="td text-right">{inr(type === 'RETAIL' ? p?.mrp : p?.dp)}</td>
                            <td className="td"><div className="flex items-center justify-center gap-1">
                              <Button size="sm" variant="ghost" aria-label="Less" icon={<Minus className="h-3 w-3" />} onClick={() => setQty(c.productId, c.qty - 1)} />
                              <Input className="w-16 text-center" type="number" min={1} value={c.qty} onChange={(e) => setQty(c.productId, Number(e.target.value) || 1)} />
                              <Button size="sm" variant="ghost" aria-label="More" icon={<Plus className="h-3 w-3" />} onClick={() => setQty(c.productId, c.qty + 1)} />
                            </div></td>
                            <td className={`td text-right ${(p?.stock ?? 0) < c.qty ? 'font-semibold text-red-600' : ''}`}>{p?.stock}</td>
                            <td className="td text-right"><Button size="sm" variant="ghost" aria-label="Remove" icon={<Trash2 className="h-4 w-4 text-red-600" />} onClick={() => setQty(c.productId, 0)} /></td>
                          </tr>
                        ); })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </Card>
        )}

        {member && type && (
          <Card title="3. Delivery and payment">
            <div className="mb-4 flex flex-wrap gap-4 text-sm">
              <label className="flex items-center gap-2"><input type="radio" className="accent-brand-700" checked={delivery === 'COUNTER'} onChange={() => setDelivery('COUNTER')} /> Handed over at the counter</label>
              <label className="flex items-center gap-2"><input type="radio" className="accent-brand-700" checked={delivery === 'COURIER'} onChange={() => setDelivery('COURIER')} /> Send by courier</label>
            </div>
            {delivery === 'COURIER' && (
              <div className="mb-4 grid gap-3 sm:grid-cols-2">
                <Field label="Name"><Input value={addr.name} onChange={(e) => setAddr({ ...addr, name: e.target.value })} /></Field>
                <Field label="Phone"><Input value={addr.phone} onChange={(e) => setAddr({ ...addr, phone: e.target.value })} /></Field>
                <Field label="Address *" className="sm:col-span-2"><Input value={addr.line1} onChange={(e) => setAddr({ ...addr, line1: e.target.value })} /></Field>
                <Field label="City *"><Input value={addr.city} onChange={(e) => setAddr({ ...addr, city: e.target.value })} /></Field>
                <Field label="State *" hint="Decides CGST + SGST or IGST"><Input value={addr.state} onChange={(e) => setAddr({ ...addr, state: e.target.value })} /></Field>
                <Field label="PIN code *"><Input value={addr.pincode} maxLength={6} inputMode="numeric" onChange={(e) => setAddr({ ...addr, pincode: e.target.value.replace(/\D/g, '') })} /></Field>
              </div>
            )}
            <Field label="Buyer GSTIN (optional)" hint="Only if the distributor wants it on the invoice"><Input className="max-w-xs uppercase" maxLength={15} value={gstin} onChange={(e) => setGstin(e.target.value.toUpperCase())} /></Field>
            <div className="mt-4">
              <OfficePaymentFields value={pay} onChange={setPay} modes={['CASH', 'UPI', 'CARD', 'BANK', 'CHEQUE', 'BILLING_WALLET']} billingBalance={member.billingBalance} />
              {lowWallet && <p className="mt-2 text-xs text-red-600">Billing wallet has {inr(member.billingBalance, 2)} — the bill is {inr(total, 2)}.</p>}
            </div>
          </Card>
        )}
      </div>

      <div className="space-y-4 xl:sticky xl:top-4 xl:self-start">
        <Card title="Bill total" subtitle={quoting ? 'Working out…' : quote?.placeOfSupply ? `Place of supply: ${quote.placeOfSupply.name} · ${quote.interState ? 'IGST' : 'CGST + SGST'}` : undefined}>
          {!quote?.totals ? <p className="text-sm text-slate-500">Choose the distributor, the bill type and the items.</p> : (
            <div className="space-y-3 text-sm">
              <div className="max-h-56 space-y-1 overflow-auto">
                {quote.lines.map((l: any) => <div key={l.productId} className="flex justify-between gap-2"><span>{l.name} × {l.qty} <span className="text-xs text-slate-500">({Number(l.gstRate)}%)</span></span><span>{inr(l.gross, 2)}</span></div>)}
              </div>
              <div className="space-y-1 border-t border-slate-200 pt-2">
                <div className="flex justify-between"><span className="text-slate-500">Taxable value</span><span>{inr(quote.totals.taxable, 2)}</span></div>
                {quote.totals.byRate.map((r: any) => <div key={r.rate} className="flex justify-between text-xs text-slate-500"><span>GST {Number(r.rate)}% on {inr(r.taxable, 2)}</span><span>{quote.interState ? `IGST ${inr(r.igst, 2)}` : `CGST ${inr(r.cgst, 2)} + SGST ${inr(r.sgst, 2)}`}</span></div>)}
                <div className="flex justify-between"><span className="text-slate-500">Total GST</span><span>{inr(quote.totals.tax, 2)}</span></div>
                <div className="flex justify-between border-t border-slate-200 pt-2 text-lg font-bold"><span>Grand total</span><span>{inr(quote.totals.grandTotal, 2)}</span></div>
                <div className="flex justify-between font-semibold text-brand-700"><span>BV</span><span>{bv(quote.totals.bv)}</span></div>
              </div>
              {quote.warnings?.map((w: string) => <p key={w} className="text-xs font-semibold text-red-600">{w}</p>)}
            </div>
          )}
          <Button className="mt-4 w-full" disabled={!!problem || quoting} onClick={() => setConfirm(true)}>Create bill</Button>
          {problem && <p className="mt-2 text-center text-xs text-slate-500">{problem}</p>}
        </Card>
      </div>

      <Modal open={confirm} onClose={() => setConfirm(false)} title="Create this bill?" size="sm"
        footer={<><Button variant="ghost" onClick={() => setConfirm(false)}>Back</Button><Button loading={saving} onClick={create}>Create bill & take payment</Button></>}>
        <div className="space-y-2 text-sm">
          <p><b>{member?.name}</b> ({member?.code}) · {type && TYPE_LABEL[type as BillType]}</p>
          <ul className="list-disc pl-5 text-slate-600">{quote?.lines?.map((l: any) => <li key={l.productId}>{l.name} × {l.qty}</li>)}</ul>
          <p className="text-lg">Total <b>{inr(total, 2)}</b> · {bv(quote?.totals?.bv)} BV</p>
          <p>Paid by <b>{pay.mode && MODE_LABEL[pay.mode as OfficeMode]}</b>{pay.reference && ` · ${pay.reference.toUpperCase()}`}</p>
          <p className="text-slate-600">{delivery === 'COUNTER' ? 'Handed over at the counter (marked delivered).' : `Courier to ${addr.city}, ${addr.state}.`}</p>
        </div>
      </Modal>
    </div>
  );
}

function OfficeBills() {
  const [f, setF] = useState({ from: '', to: '', mode: '', staff: '', q: '' });
  const [page, setPage] = useState(1);
  useEffect(() => setPage(1), [f]);
  const bad = f.from && f.to && f.to < f.from;
  const params = { from: f.from || undefined, to: f.to || undefined, mode: f.mode || undefined, staff: f.staff || undefined, q: f.q.trim() || undefined };
  const { data, isLoading } = useQuery({ queryKey: ['office-bills', params, page], queryFn: () => get('/admin/billing/bills', { ...params, page }), enabled: !bad });
  const csv = () => {
    const u = new URLSearchParams({ format: 'csv' });
    Object.entries(params).forEach(([k, v]) => v && u.set(k, v));
    openAuthed(`/admin/billing/bills?${u}`, `office-bills-${f.from || 'start'}-${f.to || 'today'}.csv`);
  };
  return (
    <div className="space-y-4">
      <Card>
        <div className="grid gap-2 md:grid-cols-[1fr_150px_150px_170px_170px_auto]">
          <div className="relative"><Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" /><Input className="pl-9" placeholder="Distributor, invoice or order no" value={f.q} onChange={(e) => setF({ ...f, q: e.target.value })} /></div>
          <Input type="date" value={f.from} max={f.to || undefined} onChange={(e) => setF({ ...f, from: e.target.value })} aria-label="From" />
          <Input type="date" value={f.to} min={f.from || undefined} onChange={(e) => setF({ ...f, to: e.target.value })} aria-label="To" />
          <Select value={f.mode} placeholder="All payment modes" onChange={(e) => setF({ ...f, mode: e.target.value })} options={(Object.keys(MODE_LABEL) as OfficeMode[]).map((m) => ({ value: m, label: MODE_LABEL[m] }))} />
          <Select value={f.staff} placeholder="All staff" onChange={(e) => setF({ ...f, staff: e.target.value })} options={(data?.staff ?? []).map((s: any) => ({ value: s.id, label: s.name }))} />
          <Button variant="outline" icon={<Download className="h-4 w-4" />} onClick={csv}>CSV</Button>
        </div>
        {bad && <p className="mt-2 text-xs text-red-600">"To" must be on or after "From"</p>}
      </Card>
      <Card title="Day totals by payment mode" subtitle={`Match these with the cash drawer and bank statement · total ${inr(data?.grandTotal, 2)}`} noPad>
        <DataTable rows={data?.dayTotals?.map((d: any) => ({ ...d, id: `${d.day}-${d.mode}` }))} empty="No office bills in this period" columns={[
          { key: 'day', header: 'Day', render: (r: any) => <b>{r.day}</b> },
          { key: 'mode', header: 'Payment mode', render: (r: any) => r.modeLabel },
          { key: 'count', header: 'Bills', align: 'right', render: (r: any) => r.count },
          { key: 'amount', header: 'Amount', align: 'right', render: (r: any) => <b>{inr(r.amount, 2)}</b> },
          { key: 'refunded', header: 'Later returned', align: 'right', render: (r: any) => (Number(r.refunded) ? inr(r.refunded, 2) : '—') },
        ]} />
      </Card>
      <Card noPad>
        <DataTable loading={isLoading} rows={data?.items?.map((r: any) => ({ ...r, id: r.paymentId }))} empty="No office bills yet" columns={[
          { key: 'date', header: 'Date', render: (r: any) => <span className="text-xs">{dateTime(r.date)}</span> },
          { key: 'invoiceNo', header: 'Invoice', render: (r: any) => <div><button className="link font-semibold" onClick={() => openAuthed(`/orders/${r.orderId}/invoice`)}>{r.invoiceNo}</button><p className="text-xs text-slate-500">{r.kind}</p></div> },
          { key: 'member', header: 'Distributor', render: (r: any) => <div><p>{r.name}</p><p className="text-xs text-brand-700">{r.code}</p></div> },
          { key: 'type', header: 'Type', render: (r: any) => <Badge>{r.type}</Badge> },
          { key: 'total', header: 'Total', align: 'right', render: (r: any) => <div><b>{inr(r.total, 2)}</b><p className="text-xs text-slate-500">{bv(r.bv)} BV</p></div> },
          { key: 'mode', header: 'Payment', render: (r: any) => <div><p>{r.modeLabel}</p>{r.reference && <p className="text-xs text-slate-500">{r.reference}{r.bank ? ` · ${r.bank}` : ''}{r.paidOn ? ` · ${r.paidOn}` : ''}</p>}</div> },
          { key: 'by', header: 'Billed by', render: (r: any) => <span className="text-xs">{r.billedByName}</span> },
          { key: 'status', header: 'Status', render: (r: any) => <Badge status={r.status} /> },
          { key: 'a', header: '', align: 'right', render: (r: any) => <div className="flex justify-end gap-1">
            <Button size="sm" variant="ghost" title="Invoice" aria-label="Invoice" icon={<FileText className="h-4 w-4" />} onClick={() => openAuthed(`/orders/${r.orderId}/invoice`)} />
            <Button size="sm" variant="ghost" title="Receipt" aria-label="Receipt" icon={<Receipt className="h-4 w-4" />} onClick={() => openAuthed(`/admin/billing/bills/${r.orderId}/receipt`)} />
          </div> },
        ]} />
        {data && <Pagination page={page} pageSize={data.pageSize} total={data.total} onChange={setPage} />}
      </Card>
    </div>
  );
}
