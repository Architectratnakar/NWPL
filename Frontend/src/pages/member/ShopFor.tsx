import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { CheckCircle2, FileText, Gift, Minus, Pencil, Plus, Search, Trash2 } from 'lucide-react';
import { errMsg, get, openAuthed, post } from '@/api/client';
import { useAuth } from '@/auth/AuthContext';
import { Badge, Button, Callout, Card, DataTable, Field, Input, KeyValue, Modal, PageHeader, Pagination, Select, Tabs, useToast } from '@/components/ui';
import { bv, dateTime, inr } from '@/lib/format';
import { IncomeToBillingModal } from '@/components/IncomeToBilling';

type OType = 'JOINING' | 'UPGRADE' | 'REPURCHASE';
const TYPE_LABEL: Record<OType, string> = { JOINING: 'Activate ID (joining)', UPGRADE: 'Upgrade to 100 BV', REPURCHASE: 'Repurchase' };
const TIER: Record<string, string> = { NONE: 'Not activated', BASIC: '40 BV', FULL: '100 BV' };
const newKey = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(16).padStart(8, '0').slice(0, 8)}-0000-4000-8000-${Math.random().toString(16).slice(2, 14).padEnd(12, '0')}`);

/** Member › Shop for others: place an order for another member's ID, paid from MY Billing wallet */
export default function ShopFor() {
  const [tab, setTab] = useState<'new' | 'join' | 'list'>('new');
  return (
    <div>
      <PageHeader icon={<Gift className="h-5 w-5" />} title="Shop for another member" subtitle="Join a new person, or activate, upgrade or repurchase for another distributor's ID — paid from your Billing wallet" />
      <Tabs value={tab} onChange={setTab} tabs={[{ value: 'new', label: 'For an existing ID' }, { value: 'join', label: 'Join a new person' }, { value: 'list', label: 'Orders I paid for others' }]} />
      {tab === 'new' ? <NewOrder onDone={() => undefined} /> : tab === 'join' ? <JoinNew /> : <MyForOthers />}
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
  /** package with the member's own products (joining / upgrade) */
  const [customize, setCustomize] = useState(false);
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
  const body = m && type ? { distributorCode: m.code, type, packageCode: isPkg ? pkg || undefined : undefined, items: isPkg ? (customize && cart.length ? cart : undefined) : cart, deliverTo } : null;
  const ready = !!body && (isPkg ? !!pkg && (!customize || cart.length > 0) : cart.length > 0);
  const chosenPkg = (packages ?? []).find((p) => p.code === pkg);
  const startCustom = () => { setCart((chosenPkg?.items ?? []).map((i: any) => ({ productId: i.productId, qty: i.qty }))); setCustomize(true); };
  const resetCustom = () => { setCart([]); setCustomize(false); };
  const { data: q, isFetching, error: quoteError } = useQuery({ queryKey: ['shop-for-quote', body], queryFn: () => post('/shop-for/quote', body), enabled: ready, retry: false });
  const [cat, setCat] = useState('All');
  const cats = useMemo(() => ['All', ...new Set((products ?? []).map((p) => p.category ?? 'Other'))], [products]);
  const shown = useMemo(() => {
    const t = search.trim().toLowerCase();
    return (products ?? []).filter((p) => (cat === 'All' || (p.category ?? 'Other') === cat) && (!t || `${p.name} ${p.sku}`.toLowerCase().includes(t)));
  }, [search, products, cat]);
  const add = (id: number) => setCart((c) => (c.some((x) => x.productId === id) ? c.map((x) => (x.productId === id ? { ...x, qty: x.qty + 1 } : x)) : [...c, { productId: id, qty: 1 }]));
  const setQty = (id: number, qty: number) => setCart((c) => (qty < 1 ? c.filter((x) => x.productId !== id) : c.map((x) => (x.productId === id ? { ...x, qty: Math.min(qty, 999) } : x))));
  const prod = (id: number) => (products ?? []).find((p) => p.id === id);
  const problem = !m ? 'Find the member' : m.blocked ? `${m.code} cannot be ordered for` : !type ? 'Choose what to order (step 2)' : !ready ? (isPkg ? (pkg ? 'Add at least one product for the package' : 'Choose a package in step 2') : 'Add products in step 2')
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
                <button key={t.type} disabled={!t.allowed} onClick={() => { setType(t.type); setPkg(''); setCart([]); setCustomize(false); }}
                  className={`rounded-xl border p-3 text-left text-sm ${type === t.type ? 'border-brand-600 bg-brand-50' : 'border-slate-200'} ${t.allowed ? 'hover:border-brand-400' : 'cursor-not-allowed opacity-50'}`}>
                  <b>{TYPE_LABEL[t.type]}</b>{t.reason && <span className="block text-xs text-slate-500">{t.reason}</span>}
                </button>
              ))}
            </div>
            {isPkg && pkgOptions.length === 0 && <div className="mb-3"><Callout tone="warn" title={`No ${type === 'UPGRADE' ? 'upgrade' : 'joining'} package is available right now`}>The company has not switched one on. Please contact the office.</Callout></div>}
            {isPkg && <Field label="Package *"><Select value={pkg} placeholder="Choose a package" onChange={(e) => { setPkg(e.target.value); setCart([]); setCustomize(false); }} options={pkgOptions.map((p) => ({ value: p.code, label: `${p.name} · ${inr(p.price)} · ${bv(p.bv)} BV` }))} /></Field>}
            {isPkg && chosenPkg && !customize && (
              <div className="mt-3 rounded-xl border border-slate-200 p-3 text-sm">
                <div className="mb-1 flex items-center justify-between gap-2">
                  <b>Products in {chosenPkg.name}</b>
                  <Button size="sm" variant="secondary" icon={<Pencil className="h-4 w-4" />} onClick={startCustom}>Change products</Button>
                </div>
                {(chosenPkg.items ?? []).length === 0 ? <p className="text-slate-500">No products set for this package — click “Change products” to choose them.</p>
                  : chosenPkg.items.map((i: any) => <p key={i.productId} className="text-slate-600">{i.product?.name ?? prod(i.productId)?.name} × {i.qty}</p>)}
              </div>
            )}
            {isPkg && chosenPkg && customize && (
              <div className="mt-3">
                <Callout tone="info" title={`Your own products for ${chosenPkg.name}`}>
                  Change quantities, remove products or add others. They must be worth at least <b>{inr(chosenPkg.price, 2)}</b> at DP; you pay the products’ DP total. The ID still gets <b>{bv(chosenPkg.bv)} BV</b>.{' '}
                  <button className="link font-semibold" onClick={resetCustom}>Back to the standard products</button>
                </Callout>
              </div>
            )}
            {(type === 'REPURCHASE' || (isPkg && customize)) && (
              <div className="mt-3">
                <div className="mb-3 flex flex-col gap-2 sm:flex-row">
                  <div className="relative flex-1">
                    <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                    <Input className="pl-9" placeholder="Search products" value={search} onChange={(e) => setSearch(e.target.value)} />
                  </div>
                </div>
                <div className="scrollbar-thin mb-3 flex gap-2 overflow-x-auto pb-1">
                  {cats.map((c) => <button key={c} onClick={() => setCat(c)} className={`shrink-0 rounded-full px-3 py-1 text-xs font-semibold ${cat === c ? 'bg-brand-700 text-white' : 'bg-white text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50'}`}>{c}</button>)}
                </div>
                {!products ? <p className="text-sm text-slate-500">Loading products…</p> : shown.length === 0 ? <p className="text-sm text-slate-500">No products match.</p> : (
                  <div className="grid max-h-[480px] gap-3 overflow-auto pr-1 sm:grid-cols-2">
                    {shown.map((p) => { const qty = cart.find((c) => c.productId === p.id)?.qty ?? 0; return (
                      <div key={p.id} className={`flex flex-col rounded-xl border p-3 text-sm ${qty ? 'border-brand-500 bg-brand-50/50' : 'border-slate-200'}`}>
                        <div className="flex items-start justify-between gap-2">
                          <div><b className="text-slate-900">{p.name}</b><p className="text-xs text-slate-400">{p.sku}{p.category ? ` · ${p.category}` : ''}</p></div>
                          <span className="shrink-0 rounded-full bg-brand-700 px-2 py-0.5 text-[10px] font-bold text-white">{bv(p.bv)} BV</span>
                        </div>
                        <div className="mt-1 flex items-baseline gap-2"><b className="text-base">{inr(p.dp)}</b><span className="text-xs text-slate-400 line-through">{inr(p.mrp)}</span></div>
                        <div className="mt-2">
                          {qty ? (
                            <div className="flex items-center justify-between rounded-lg bg-white p-1 ring-1 ring-brand-200">
                              <button className="rounded-md p-1.5 text-brand-800 hover:bg-brand-50" aria-label="One less" onClick={() => setQty(p.id, qty - 1)}><Minus className="h-4 w-4" /></button>
                              <Input className="h-8 w-16 text-center" type="number" min={1} value={qty} onChange={(e) => setQty(p.id, Number(e.target.value) || 1)} />
                              <button className="rounded-md p-1.5 text-brand-800 hover:bg-brand-50" aria-label="One more" onClick={() => setQty(p.id, qty + 1)}><Plus className="h-4 w-4" /></button>
                            </div>
                          ) : <Button size="sm" variant="secondary" className="w-full" icon={<Plus className="h-4 w-4" />} onClick={() => add(p.id)}>Add</Button>}
                        </div>
                      </div>
                    ); })}
                  </div>
                )}
                {cart.length > 0 && (
                  <div className="mt-3 rounded-xl border border-slate-200 p-3 text-sm">
                    <p className="mb-1 font-semibold">Chosen for {m.name}:</p>
                    {isPkg && <p className="mb-1 text-xs text-slate-500">Chosen ₹{cart.reduce((a, c) => a + Number(prod(c.productId)?.dp ?? 0) * c.qty, 0).toLocaleString('en-IN')} of at least ₹{Number(chosenPkg?.price ?? 0).toLocaleString('en-IN')}</p>}
                    {cart.map((c) => { const p = prod(c.productId); return (
                      <div key={c.productId} className="flex items-center justify-between gap-2 py-0.5">
                        <span>{p?.name} × {c.qty}</span>
                        <span className="flex items-center gap-2">{inr(Number(p?.dp ?? 0) * c.qty)}<button aria-label="Remove" onClick={() => setQty(c.productId, 0)}><Trash2 className="h-4 w-4 text-red-600" /></button></span>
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
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ['shop-for-orders', page, q.trim()],
    queryFn: () => get('/shop-for/orders', { page, q: q.trim() || undefined }),
    refetchOnMount: 'always',
  });
  return (
    <div className="space-y-4">
      <Card>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm">Paid for other members: <b>{inr(data?.totalSpent, 2)}</b> · {data?.total ?? 0} order{data?.total === 1 ? '' : 's'}</p>
          <div className="flex gap-2">
            <div className="relative"><Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" /><Input className="w-64 pl-9" placeholder="Member ID, name or order no" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} /></div>
            <Button variant="outline" loading={isFetching && !isLoading} onClick={() => refetch()}>Refresh</Button>
          </div>
        </div>
      </Card>
      {isError && <Callout tone="danger" title="Your orders could not be loaded">{errMsg(error)} <button className="link font-semibold" onClick={() => refetch()}>Try again</button></Callout>}
      <Card noPad>
        <DataTable loading={isLoading} rows={data?.items} onRowClick={(r: any) => setOpen(r.id)} empty={isError ? 'Could not load — try again' : q ? 'No order matches' : 'You have not shopped for anyone yet'} columns={[
          { key: 'paidAt', header: 'Date', render: (r: any) => <span className="text-xs">{dateTime(r.paidAt ?? r.createdAt)}</span> },
          { key: 'member', header: 'For', render: (r: any) => <div><b>{r.memberName}</b><p className="text-xs text-brand-700">{r.memberCode}</p></div> },
          { key: 'orderNo', header: 'Order', render: (r: any) => <div><p className="font-semibold">{r.orderNo}</p><p className="text-xs text-slate-500">{({ JOINING: 'Activation (joining)', UPGRADE: 'Upgrade', REPURCHASE: 'Repurchase' } as Record<string, string>)[r.type] ?? r.type}</p></div> },
          { key: 'amount', header: 'Paid', align: 'right', render: (r: any) => <div><b>{inr(r.amount, 2)}</b><p className="text-xs text-slate-500">{bv(r.bvTotal)} BV</p></div> },
          { key: 'status', header: 'Status', render: (r: any) => <div><Badge status={r.status} />{r.paymentStatus === 'REFUNDED' && <p className="text-[11px] text-slate-500">refunded to your Billing wallet</p>}</div> },
          { key: 'a', header: '', align: 'right', render: (r: any) => <div className="flex justify-end gap-1">
            <Button size="sm" variant="ghost" onClick={(e) => { e.stopPropagation(); setOpen(r.id); }}>Details</Button>
            {r.invoiceNo && <Button size="sm" variant="ghost" icon={<FileText className="h-4 w-4" />} onClick={(e) => { e.stopPropagation(); openAuthed(`/orders/${r.id}/invoice`); }}>Invoice</Button>}
          </div> },
        ]} />
        {data && <Pagination page={page} pageSize={data.pageSize} total={data.total} onChange={setPage} />}
      </Card>
      {open && <ForOtherDetail id={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

function ForOtherDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const { data: o, isError, error } = useQuery({ queryKey: ['shop-for-order', id], queryFn: () => get(`/shop-for/orders/${id}`) });
  return (
    <Modal open onClose={onClose} title={o ? `Order ${o.orderNo}` : 'Order'} size="lg"
      footer={<>{o?.invoiceNo && <Button variant="outline" icon={<FileText className="h-4 w-4" />} onClick={() => openAuthed(`/orders/${id}/invoice`)}>Invoice</Button>}<Button onClick={onClose}>Close</Button></>}>
      {isError ? <Callout tone="danger">{errMsg(error)}</Callout> : !o ? <p className="text-sm text-slate-500">Loading…</p> : (
        <div className="space-y-4 text-sm">
          <KeyValue cols={3} items={[
            ['For', <span key="f"><b>{o.member.name}</b> ({o.member.code})</span>], ['Type', o.package ? `${o.type} · ${o.package.name}` : o.type], ['Status', <Badge key="s" status={o.status} />],
            ['Paid', dateTime(o.paidAt)], ['Invoice', o.invoiceNo ?? '—'], ['Delivery', o.delivery.pickup ? `${o.delivery.to} (pick-up)` : `${o.delivery.to}${o.delivery.city ? `, ${o.delivery.city}` : ''}`],
          ]} />
          <div className="overflow-hidden rounded-xl border border-slate-200">
            <table className="min-w-full text-sm">
              <thead className="bg-slate-50"><tr><th className="th">Product</th><th className="th text-right">Qty</th><th className="th text-right">Rate</th><th className="th text-right">Amount</th></tr></thead>
              <tbody className="divide-y divide-slate-100">
                {o.items.map((i: any, k: number) => <tr key={k}><td className="td">{i.name}<span className="block text-xs text-slate-400">{i.sku}</span></td><td className="td text-right">{i.qty}</td><td className="td text-right">{inr(i.unitPrice, 2)}</td><td className="td text-right">{inr(Number(i.unitPrice) * i.qty, 2)}</td></tr>)}
              </tbody>
            </table>
          </div>
          <div className="ml-auto max-w-xs space-y-1">
            <div className="flex justify-between"><span className="text-slate-500">Taxable value</span><span>{inr(o.subTotal, 2)}</span></div>
            <div className="flex justify-between"><span className="text-slate-500">GST (included)</span><span>{inr(o.gstTotal, 2)}</span></div>
            <div className="flex justify-between text-base font-bold"><span>Paid from your Billing wallet</span><span>{inr(o.grandTotal, 2)}</span></div>
            <div className="flex justify-between text-brand-700"><span>BV (to {o.member.name})</span><b>{bv(o.bvTotal)}</b></div>
          </div>
          {o.returns?.length > 0 && <Callout tone="info" title="Return">{o.returns.map((r: any) => `${r.status.toLowerCase()} — ${r.reason}`).join(' · ')}{o.payment?.status === 'REFUNDED' && ' · the money came back to your Billing wallet'}</Callout>}
        </div>
      )}
    </Modal>
  );
}

/** Join a NEW person: register their ID and activate it with a joining package, paid from MY Billing wallet */
function JoinNew() {
  const toast = useToast();
  const qc = useQueryClient();
  const { user } = useAuth();
  const empty = { fullName: '', mobile: '', email: '', password: '', password2: '', sponsorCode: '', side: 'LEFT' as 'LEFT' | 'RIGHT', gender: '', city: '', state: '', pincode: '', packageCode: '', deliverTo: 'ME' as 'MEMBER' | 'ME', accept: false };
  const [f, setF] = useState(empty);
  const [orderKey, setOrderKey] = useState(newKey());
  const [confirm, setConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState<any>(null);
  const [moveOpen, setMoveOpen] = useState(false);
  const { data: packages } = useQuery({ queryKey: ['packages'], queryFn: () => get<any[]>('/catalog/packages') });
  const { data: w } = useQuery({ queryKey: ['wallet', 'pay'], queryFn: () => get('/finance/wallet', { pageSize: 1 }) });
  const joinPkgs = (packages ?? []).filter((p) => !p.isUpgrade);
  const pkg = joinPkgs.find((p) => p.code === f.packageCode);
  const billing = Number(w?.wallet?.billingBalance ?? 0);
  const income = Number(w?.wallet?.balance ?? 0);
  const price = Number(pkg?.price ?? 0);
  const set = (k: keyof typeof empty, v: any) => setF({ ...f, [k]: v });
  const problem =
    f.fullName.trim().length < 3 ? 'Enter the full name (at least 3 letters)'
    : !/^[6-9]\d{9}$/.test(f.mobile) ? 'Enter a valid 10-digit mobile number'
    : f.email && !/^\S+@\S+\.\S+$/.test(f.email) ? 'The email is not valid'
    : f.password.length < 8 || !/[A-Z]/.test(f.password) || !/\d/.test(f.password) ? 'Password: at least 8 characters with a capital letter and a number'
    : f.password !== f.password2 ? 'The two passwords are not the same'
    : f.pincode && !/^\d{6}$/.test(f.pincode) ? 'PIN code must be 6 digits'
    : !pkg ? (joinPkgs.length ? 'Choose a joining package' : 'No joining package is switched on — contact the office')
    : !price ? 'This package has no price yet'
    : billing < price ? `Not enough in your Billing wallet: ${inr(price, 2)} needed, ${inr(billing, 2)} available`
    : !f.accept ? 'Tick: the new member accepts the distributor agreement' : null;

  const submit = async () => {
    setSaving(true);
    try {
      const r = await post('/shop-for/new-member', {
        orderKey, fullName: f.fullName.trim(), mobile: f.mobile, email: f.email.trim() || undefined, password: f.password, sponsorCode: f.sponsorCode.trim() || undefined,
        side: f.side, gender: f.gender || undefined, city: f.city || undefined, state: f.state || undefined, pincode: f.pincode || undefined, packageCode: f.packageCode, deliverTo: f.deliverTo, acceptAgreement: true,
      });
      setDone(r);
      setConfirm(false);
      await qc.invalidateQueries();
      if (r.activated) toast.success(`${r.member.name} joined as ${r.member.code} and is active`);
      else toast.error(`ID ${r.member.code} was created but not activated: ${r.error}`);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setSaving(false);
    }
  };

  if (done) {
    return (
      <Card>
        <div className="flex flex-col items-center gap-3 py-6 text-center">
          <CheckCircle2 className={`h-12 w-12 ${done.activated ? 'text-brand-600' : 'text-amber-500'}`} />
          <h2 className="text-xl font-bold">{done.member.name} — new ID <span className="text-brand-700">{done.member.code}</span></h2>
          {done.activated
            ? <p className="text-sm text-slate-600">Joined under {done.member.sponsor} ({done.member.side === 'LEFT' ? 'left' : 'right'} side) and activated: {done.order.orderNo} · invoice {done.order.invoiceNo} · {inr(done.order.grandTotal)} paid from your Billing wallet · {bv(done.order.bvTotal)} BV.</p>
            : <Callout tone="warn" title="The ID was created, but not activated">{done.error} — activate it from “For an existing ID” with ID {done.member.code}.</Callout>}
          <div className="rounded-xl bg-slate-50 p-3 text-left text-sm">
            <p>Give the new member their login:</p>
            <p>Distributor ID: <b>{done.member.code}</b> · or mobile <b>{done.member.mobile}</b></p>
            <p>Password: the one you entered — ask them to change it after the first login (Profile → Change password).</p>
          </div>
          <div className="flex flex-wrap justify-center gap-2">
            {done.order && <Button variant="outline" icon={<FileText className="h-4 w-4" />} onClick={() => openAuthed(`/orders/${done.order.id}/invoice`)}>View invoice</Button>}
            <Button icon={<Plus className="h-4 w-4" />} onClick={() => { setDone(null); setF(empty); setOrderKey(newKey()); }}>Join another person</Button>
          </div>
        </div>
      </Card>
    );
  }

  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <Card title="1. The new person" subtitle="Their own details — they will log in with this mobile number">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Full name *"><Input value={f.fullName} maxLength={100} onChange={(e) => set('fullName', e.target.value)} /></Field>
          <Field label="Mobile *"><Input value={f.mobile} maxLength={10} inputMode="numeric" onChange={(e) => set('mobile', e.target.value.replace(/\D/g, ''))} /></Field>
          <Field label="Email (optional)"><Input type="email" value={f.email} onChange={(e) => set('email', e.target.value)} /></Field>
          <Field label="Gender (optional)"><Select value={f.gender} placeholder="—" onChange={(e) => set('gender', e.target.value)} options={[{ value: 'MALE', label: 'Male' }, { value: 'FEMALE', label: 'Female' }, { value: 'OTHER', label: 'Other' }]} /></Field>
          <Field label="Password for them *" hint="8+ characters, a capital letter and a number"><Input type="password" autoComplete="new-password" value={f.password} onChange={(e) => set('password', e.target.value)} /></Field>
          <Field label="Password again *"><Input type="password" autoComplete="new-password" value={f.password2} onChange={(e) => set('password2', e.target.value)} /></Field>
          <Field label="City"><Input value={f.city} onChange={(e) => set('city', e.target.value)} /></Field>
          <Field label="State"><Input value={f.state} onChange={(e) => set('state', e.target.value)} /></Field>
          <Field label="PIN code"><Input value={f.pincode} maxLength={6} inputMode="numeric" onChange={(e) => set('pincode', e.target.value.replace(/\D/g, ''))} /></Field>
        </div>
      </Card>
      <Card title="2. Place in the tree and package">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Sponsor ID" hint={`Empty = you (${user?.distributorCode ?? 'your ID'})`}><Input className="uppercase" placeholder={user?.distributorCode ?? ''} value={f.sponsorCode} onChange={(e) => set('sponsorCode', e.target.value)} /></Field>
          <Field label="Side *"><Select value={f.side} onChange={(e) => set('side', e.target.value)} options={[{ value: 'LEFT', label: 'Left (placed at the end of the left leg)' }, { value: 'RIGHT', label: 'Right (placed at the end of the right leg)' }]} /></Field>
          <Field label="Joining package *" className="sm:col-span-2">
            <Select value={f.packageCode} placeholder={joinPkgs.length ? 'Choose a package' : 'No joining package available'} onChange={(e) => set('packageCode', e.target.value)} options={joinPkgs.map((p) => ({ value: p.code, label: `${p.name} · ${inr(p.price)} · ${bv(p.bv)} BV` }))} />
          </Field>
          <div className="flex flex-wrap gap-4 text-sm sm:col-span-2">
            <span className="font-semibold">Deliver the products to:</span>
            <label className="flex items-center gap-2"><input type="radio" className="accent-brand-700" checked={f.deliverTo === 'ME'} onChange={() => set('deliverTo', 'ME')} /> Me (my address)</label>
            <label className="flex items-center gap-2"><input type="radio" className="accent-brand-700" checked={f.deliverTo === 'MEMBER'} onChange={() => set('deliverTo', 'MEMBER')} /> The new member (pick-up — no street address yet)</label>
          </div>
        </div>
      </Card>
      <Card title="3. Pay and join">
        <div className="space-y-2 text-sm">
          {pkg && <div className="flex justify-between text-lg font-bold"><span>{pkg.name}</span><span>{inr(price, 2)}</span></div>}
          <div className={`rounded-lg p-3 ${pkg && billing < price ? 'bg-red-50 text-red-800' : 'bg-brand-50 text-brand-800'}`}>
            Your Billing wallet: <b>{inr(billing, 2)}</b>
            {pkg && billing < price && <> — not enough.{income > 0 && <> <button className="link font-semibold" onClick={() => setMoveOpen(true)}>Use {inr(income, 2)} from my Income wallet →</button> ·</>} <Link className="link font-semibold" to="/app/add-fund">Add fund →</Link></>}
          </div>
          <label className="flex items-start gap-2"><input type="checkbox" className="mt-1 h-4 w-4 accent-brand-700" checked={f.accept} onChange={(e) => set('accept', e.target.checked)} /> <span>The new member has read and accepts the <b>Distributor Agreement</b>, <b>Privacy Notice</b> and <b>Return Policy</b>, understands that income depends on genuine product sales and is not guaranteed, and agrees that I register them.</span></label>
          {problem && <p className="font-semibold text-red-600">{problem}</p>}
          <Button className="w-full" size="lg" disabled={!!problem} onClick={() => setConfirm(true)}>{pkg ? `Register & activate — pay ${inr(price, 2)}` : 'Register & activate'}</Button>
        </div>
      </Card>
      <IncomeToBillingModal open={moveOpen} onClose={() => setMoveOpen(false)} suggest={price - billing} />
      <Modal open={confirm} onClose={() => setConfirm(false)} title="Join this person?" size="sm"
        footer={<><Button variant="ghost" onClick={() => setConfirm(false)}>Back</Button><Button loading={saving} onClick={submit}>Register & pay {inr(price, 2)}</Button></>}>
        <div className="space-y-2 text-sm">
          <p><b>{f.fullName}</b> · {f.mobile}</p>
          <p>Sponsor <b>{(f.sponsorCode.trim() || user?.distributorCode || '').toUpperCase()}</b> · {f.side === 'LEFT' ? 'left' : 'right'} side</p>
          <p>{pkg?.name} — <b>{inr(price, 2)}</b> from <b>your</b> Billing wallet</p>
          <p className="text-slate-600">A new distributor ID is created and activated straight away. The BV and the income from it belong to the new member.</p>
        </div>
      </Modal>
    </div>
  );
}
