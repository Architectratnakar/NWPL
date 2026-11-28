import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { CheckCircle2, FileText, Gift, Minus, Plus, Search, Trash2 } from 'lucide-react';
import { errMsg, get, openAuthed, post } from '@/api/client';
import { Badge, Button, Callout, Card, DataTable, Field, Input, KeyValue, Modal, PageHeader, Pagination, Select, Tabs, useToast } from '@/components/ui';
import { bv, dateTime, inr } from '@/lib/format';
import { IncomeToBillingModal } from '@/components/IncomeToBilling';

type OType = 'JOINING' | 'UPGRADE' | 'REPURCHASE';
const TYPE_LABEL: Record<OType, string> = { JOINING: 'Activate ID (joining)', UPGRADE: 'Upgrade to 100 BV', REPURCHASE: 'Repurchase' };
const TIER: Record<string, string> = { NONE: 'Not activated', BASIC: '40 BV', FULL: '100 BV' };
const newKey = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(16).padStart(8, '0').slice(0, 8)}-0000-4000-8000-${Math.random().toString(16).slice(2, 14).padEnd(12, '0')}`);

/** Member › Shop for others: place an order for another member's ID, paid from MY Billing wallet */
export default function ShopFor() {
  const [tab, setTab] = useState<'new' | 'list'>('new');
  return (
    <div>
      <PageHeader icon={<Gift className="h-5 w-5" />} title="Shop for another member" subtitle="Activate, upgrade or repurchase for another distributor's ID — paid from your Billing wallet" />
      <Tabs value={tab} onChange={setTab} tabs={[{ value: 'new', label: 'New order' }, { value: 'list', label: 'Orders I paid for others' }]} />
      {tab === 'new' ? <NewOrder onDone={() => undefined} /> : <MyForOthers />}
    </div>
  );
}

function NewOrder({ onDone }: { onDone: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [code, setCode] = useState('');
  const [m, setM] = useState<any>(null);
  const [finding, setFinding] = useState(false);
  const [type, setType] = useState<OType | ''>('');
  const [pkg, setPkg] = useState('');
  const [cart, setCart] = useState<{ productId: number; qty: number }[]>([]);
  const [search, setSearch] = useState('');
  const [deliverTo, setDeliverTo] = useState<'MEMBER' | 'ME'>('MEMBER');
  const [orderKey, setOrderKey] = useState(newKey());
  const [confirm, setConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState<any>(null);
  const [moveOpen, setMoveOpen] = useState(false);
  const { data: w } = useQuery({ queryKey: ['wallet', 'pay'], queryFn: () => get('/finance/wallet', { pageSize: 1 }) });
  const myIncome = Number(w?.wallet?.balance ?? 0);
  const { data: products } = useQuery({ queryKey: ['products'], queryFn: () => get<any[]>('/catalog/products') });
  const { data: packages } = useQuery({ queryKey: ['packages'], queryFn: () => get<any[]>('/catalog/packages') });

  const reset = () => { setCode(''); setM(null); setType(''); setPkg(''); setCart([]); setSearch(''); setDeliverTo('MEMBER'); setOrderKey(newKey()); setDone(null); };
  const find = async () => {
    if (code.trim().length < 3) return;
    setFinding(true);
    try {
      setM(await get(`/shop-for/member/${encodeURIComponent(code.trim().toUpperCase())}`));
      setType(''); setPkg(''); setCart([]);
    } catch (e) {
      setM(null);
      toast.error(errMsg(e));
    } finally {
      setFinding(false);
    }
  };
  const isPkg = type === 'JOINING' || type === 'UPGRADE';
  const pkgOptions = (packages ?? []).filter((p) => (type === 'UPGRADE' ? p.isUpgrade : !p.isUpgrade));
  const body = m && type ? { distributorCode: m.code, type, packageCode: isPkg ? pkg || undefined : undefined, items: isPkg ? undefined : cart, deliverTo } : null;
  const ready = !!body && (isPkg ? !!pkg : cart.length > 0);
  const { data: q, isFetching, error: quoteError } = useQuery({ queryKey: ['shop-for-quote', body], queryFn: () => post('/shop-for/quote', body), enabled: ready, retry: false });
  const found = useMemo(() => {
    const s = search.trim().toLowerCase();
    return s ? (products ?? []).filter((p) => `${p.name} ${p.sku}`.toLowerCase().includes(s)).slice(0, 8) : [];
  }, [search, products]);
  const add = (id: number) => { setCart((c) => (c.some((x) => x.productId === id) ? c.map((x) => (x.productId === id ? { ...x, qty: x.qty + 1 } : x)) : [...c, { productId: id, qty: 1 }])); setSearch(''); };
  const setQty = (id: number, qty: number) => setCart((c) => (qty < 1 ? c.filter((x) => x.productId !== id) : c.map((x) => (x.productId === id ? { ...x, qty: Math.min(qty, 999) } : x))));
  const prod = (id: number) => (products ?? []).find((p) => p.id === id);
  const problem = !m ? 'Find the member' : m.blocked ? `${m.code} cannot be ordered for` : !type ? 'Choose what to order (step 2)' : !ready ? (isPkg ? 'Choose a package in step 2' : 'Add products in step 2')
    : quoteError ? errMsg(quoteError) : !q ? 'Working out the total…' : q.warnings?.[0] ?? (!q.enough ? `Not enough in your Billing wallet: ₹${Number(q.totals?.grandTotal ?? 0).toLocaleString('en-IN')} needed, ₹${Number(q.myBillingBalance).toLocaleString('en-IN')} available` : null);

  const place = async () => {
    setSaving(true);
    try {
      const r = await post('/shop-for/orders', { ...body, orderKey });
      setDone(r);
      setConfirm(false);
      await qc.invalidateQueries();
      toast.success(`Order ${r.order.orderNo} placed for ${m.name}`);
      onDone();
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
          <h2 className="text-xl font-bold">Order placed for {o.member?.fullName} ({o.member?.distributorCode})</h2>
          <p className="text-sm text-slate-600">{o.orderNo} · invoice {o.invoiceNo} · {inr(o.grandTotal)} paid from your Billing wallet · {bv(o.bvTotal)} BV to {o.member?.fullName}</p>
          {done.duplicate && <Callout tone="warn">This order was already placed by your first click — you were charged only once.</Callout>}
          <div className="flex flex-wrap justify-center gap-2">
            <Button variant="outline" icon={<FileText className="h-4 w-4" />} onClick={() => openAuthed(`/orders/${o.id}/invoice`)}>View invoice</Button>
            <Button icon={<Plus className="h-4 w-4" />} onClick={reset}>New order</Button>
          </div>
        </div>
      </Card>
    );
  }

  return (
    <div className="mx-auto max-w-3xl">
      <div className="space-y-5">
        <Card title="1. Member">
          <div className="flex gap-2">
            <Input className="max-w-xs uppercase" placeholder="Their distributor ID, e.g. NW100849" value={code} onChange={(e) => setCode(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && find()} />
            <Button loading={finding} icon={<Search className="h-4 w-4" />} onClick={find}>Find</Button>
          </div>
          {m && (
            <div className="mt-4 space-y-3">
              {m.blocked && <Callout tone="danger" title={`${m.code} is ${m.status.toLowerCase()}`}>Orders cannot be placed for this ID.</Callout>}
              <KeyValue cols={3} items={[
                ['Name', <b key="n">{m.name}</b>], ['ID', m.code], ['Mobile', m.mobile],
                ['Status', <Badge key="s" status={m.status} />], ['Package', TIER[m.packageTier] ?? m.packageTier], ['City / state', [m.city, m.state].filter(Boolean).join(', ') || '—'],
              ]} />
              <p className="text-xs text-slate-500">Check the name before you pay. {m.inMyTeam ? 'This member is in your team.' : 'This member is not in your team.'}</p>
            </div>
          )}
        </Card>

        {m && !m.blocked && (
          <Card title="2. What to order">
            <div className="mb-4 grid gap-2 sm:grid-cols-3">
              {m.types.filter((t: any) => t.type !== 'RETAIL').map((t: { type: OType; allowed: boolean; reason: string | null }) => (
                <button key={t.type} disabled={!t.allowed} onClick={() => { setType(t.type); setPkg(''); setCart([]); }}
                  className={`rounded-xl border p-3 text-left text-sm ${type === t.type ? 'border-brand-600 bg-brand-50' : 'border-slate-200'} ${t.allowed ? 'hover:border-brand-400' : 'cursor-not-allowed opacity-50'}`}>
                  <b>{TYPE_LABEL[t.type]}</b>{t.reason && <span className="block text-xs text-slate-500">{t.reason}</span>}
                </button>
              ))}
            </div>
            {isPkg && <Field label="Package *"><Select value={pkg} placeholder="Choose a package" onChange={(e) => setPkg(e.target.value)} options={pkgOptions.map((p) => ({ value: p.code, label: `${p.name} · ${inr(p.price)} · ${bv(p.bv)} BV` }))} /></Field>}
            {type === 'REPURCHASE' && (
              <div>
                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                  <Input className="pl-9" placeholder="Search product by name" value={search} onChange={(e) => setSearch(e.target.value)} />
                  {found.length > 0 && (
                    <div className="absolute z-10 mt-1 w-full overflow-hidden rounded-xl border border-slate-200 bg-white shadow-lg">
                      {found.map((p) => (
                        <button key={p.id} disabled={p.stock < 1} onClick={() => add(p.id)} className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-slate-50 disabled:opacity-50">
                          <span><b>{p.name}</b><span className="block text-xs text-slate-500">DP {inr(p.dp)} · {bv(p.bv)} BV</span></span>
                          <span className="text-xs text-slate-500">{p.stock < 1 ? 'Out of stock' : ''}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                {cart.length > 0 && (
                  <div className="mt-3 divide-y divide-slate-100 rounded-xl border border-slate-200">
                    {cart.map((c) => { const p = prod(c.productId); return (
                      <div key={c.productId} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                        <span><b>{p?.name}</b><span className="block text-xs text-slate-500">{inr(p?.dp)} · {bv(p?.bv)} BV</span></span>
                        <div className="flex items-center gap-1">
                          <Button size="sm" variant="ghost" aria-label="Less" icon={<Minus className="h-3 w-3" />} onClick={() => setQty(c.productId, c.qty - 1)} />
                          <Input className="w-16 text-center" type="number" min={1} value={c.qty} onChange={(e) => setQty(c.productId, Number(e.target.value) || 1)} />
                          <Button size="sm" variant="ghost" aria-label="More" icon={<Plus className="h-3 w-3" />} onClick={() => setQty(c.productId, c.qty + 1)} />
                          <Button size="sm" variant="ghost" aria-label="Remove" icon={<Trash2 className="h-4 w-4 text-red-600" />} onClick={() => setQty(c.productId, 0)} />
                        </div>
                      </div>
                    ); })}
                  </div>
                )}
              </div>
            )}
            {type && (
              <div className="mt-4 flex flex-wrap gap-4 text-sm">
                <span className="font-semibold">Deliver to:</span>
                <label className="flex items-center gap-2"><input type="radio" className="accent-brand-700" checked={deliverTo === 'MEMBER'} onChange={() => setDeliverTo('MEMBER')} /> {m.name}{!m.hasAddress && <span className="text-xs text-slate-500">(no address on file — pick-up)</span>}</label>
                <label className="flex items-center gap-2"><input type="radio" className="accent-brand-700" checked={deliverTo === 'ME'} onChange={() => setDeliverTo('ME')} /> Me (my address)</label>
              </div>
            )}
          </Card>
        )}

        {m && !m.blocked && (
          <Card title="3. Pay" subtitle={isFetching ? 'Working out…' : undefined}>
            {q?.totals && (
              <div className="space-y-1 text-sm">
                {q.lines.map((l: any) => <div key={l.productId} className="flex justify-between gap-2"><span>{l.name} × {l.qty}</span><span>{inr(l.gross, 2)}</span></div>)}
                <div className="flex justify-between border-t border-slate-200 pt-2"><span className="text-slate-500">Taxable value</span><span>{inr(q.totals.taxable, 2)}</span></div>
                <div className="flex justify-between"><span className="text-slate-500">GST (included)</span><span>{inr(q.totals.tax, 2)}</span></div>
                <div className="flex justify-between text-lg font-bold"><span>Total</span><span>{inr(q.totals.grandTotal, 2)}</span></div>
                <div className="flex justify-between font-semibold text-brand-700"><span>BV (goes to {m.name})</span><span>{bv(q.totals.bv)}</span></div>
              </div>
            )}
            <div className={`mt-3 rounded-lg p-3 text-sm ${q && !q.enough ? 'bg-red-50 text-red-800' : 'bg-brand-50 text-brand-800'}`}>
              Your Billing wallet: <b>{inr(q?.myBillingBalance ?? m.myBillingBalance, 2)}</b>
              {q && !q.enough && <> — not enough for this order.{myIncome > 0 && <> <button className="link font-semibold" onClick={() => setMoveOpen(true)}>Use {inr(myIncome, 2)} from my Income wallet →</button> ·</>} <Link className="link font-semibold" to="/app/add-fund">Add fund →</Link></>}
              <span className="block text-xs opacity-80">Orders are paid from the Billing wallet. Income wallet money can be moved to it first.</span>
            </div>
            {problem && <p className={`mt-3 text-sm font-semibold ${quoteError || q?.warnings?.length || (q && !q.enough) ? 'text-red-600' : 'text-slate-500'}`}>{problem}</p>}
            <Button className="mt-4 w-full" size="lg" disabled={!!problem || isFetching} onClick={() => setConfirm(true)}>
              {q?.totals ? `Pay ${inr(q.totals.grandTotal, 2)} from my Billing wallet` : 'Pay from my Billing wallet'}
            </Button>
          </Card>
        )}
      </div>

      <IncomeToBillingModal open={moveOpen} onClose={() => setMoveOpen(false)} suggest={q?.totals ? Number(q.totals.grandTotal) - Number(q.myBillingBalance) : undefined} />
      <Modal open={confirm} onClose={() => setConfirm(false)} title="Pay for this order?" size="sm"
        footer={<><Button variant="ghost" onClick={() => setConfirm(false)}>Back</Button><Button loading={saving} onClick={place}>Pay {inr(q?.totals?.grandTotal, 2)}</Button></>}>
        <div className="space-y-2 text-sm">
          <p>For <b>{m?.name}</b> ({m?.code}) · {type && TYPE_LABEL[type as OType]}</p>
          <ul className="list-disc pl-5 text-slate-600">{q?.lines?.map((l: any) => <li key={l.productId}>{l.name} × {l.qty}</li>)}</ul>
          <p className="text-lg">Total <b>{inr(q?.totals?.grandTotal, 2)}</b> from <b>your</b> Billing wallet</p>
          <p className="text-slate-600">The order, the invoice and the {bv(q?.totals?.bv)} BV belong to {m?.name}. If it is returned later, the money comes back to your Billing wallet.</p>
        </div>
      </Modal>
    </div>
  );
}

function MyForOthers() {
  const [page, setPage] = useState(1);
  const { data, isLoading } = useQuery({ queryKey: ['shop-for-orders', page], queryFn: () => get('/shop-for/orders', { page }) });
  return (
    <div className="space-y-4">
      <Card><p className="text-sm">Total paid for other members: <b>{inr(data?.totalSpent, 2)}</b></p></Card>
      <Card noPad>
        <DataTable loading={isLoading} rows={data?.items} empty="You have not shopped for anyone yet" columns={[
          { key: 'paidAt', header: 'Date', render: (r: any) => <span className="text-xs">{dateTime(r.paidAt)}</span> },
          { key: 'member', header: 'For', render: (r: any) => <div><b>{r.memberName}</b><p className="text-xs text-brand-700">{r.memberCode}</p></div> },
          { key: 'orderNo', header: 'Order', render: (r: any) => <div><p className="font-semibold">{r.orderNo}</p><p className="text-xs text-slate-500">{r.type}</p></div> },
          { key: 'amount', header: 'Paid', align: 'right', render: (r: any) => <div><b>{inr(r.amount, 2)}</b><p className="text-xs text-slate-500">{bv(r.bvTotal)} BV</p></div> },
          { key: 'status', header: 'Status', render: (r: any) => <div><Badge status={r.status} />{r.paymentStatus === 'REFUNDED' && <p className="text-[11px] text-slate-500">refunded to your Billing wallet</p>}</div> },
          { key: 'a', header: '', align: 'right', render: (r: any) => r.invoiceNo && <Button size="sm" variant="ghost" icon={<FileText className="h-4 w-4" />} onClick={() => openAuthed(`/orders/${r.id}/invoice`)}>Invoice</Button> },
        ]} />
        {data && <Pagination page={page} pageSize={data.pageSize} total={data.total} onChange={setPage} />}
      </Card>
    </div>
  );
}
