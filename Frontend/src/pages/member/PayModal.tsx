import { CheckCircle2, CreditCard, FileText, Loader2, ShieldCheck, WalletCards, XCircle } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { get, post, errMsg, openAuthed } from '@/api/client';
import { useAuth } from '@/auth/AuthContext';
import { Button, Modal, useToast } from '@/components/ui';
import { bv, inr } from '@/lib/format';
import { IncomeToBillingModal } from '@/components/IncomeToBilling';
import { useState } from 'react';

export interface OrderLite { id: string; orderNo: string; type: string; grandTotal: string; gstTotal: string; subTotal: string; bvTotal: string }

declare global {
  interface Window { Razorpay?: new (o: Record<string, unknown>) => { open: () => void; on: (ev: string, fn: (r: any) => void) => void } }
}

/** Loads Razorpay Checkout only when a member actually pays */
let loading: Promise<void> | null = null;
function loadCheckout() {
  if (window.Razorpay) return Promise.resolve();
  loading ??= new Promise<void>((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://checkout.razorpay.com/v1/checkout.js';
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => { loading = null; reject(new Error('The payment window could not be loaded. Check your internet and try again.')); };
    document.body.appendChild(s);
  });
  return loading;
}

type Stage = 'choose' | 'paying' | 'verifying' | 'paid' | 'failed';

/** Pay an unpaid order: online (Razorpay), or from the Billing wallet. DEMO mode keeps the test button. */
export default function PayModal({ order, onClose, onPaid }: { order: OrderLite | null; onClose: () => void; onPaid?: () => void }) {
  const [busy, setBusy] = useState<false | 'online' | 'billing'>(false);
  const [stage, setStage] = useState<Stage>('choose');
  const [failMsg, setFailMsg] = useState('');
  const [paidInvoice, setPaidInvoice] = useState<string | null>(null);
  const [moveOpen, setMoveOpen] = useState(false);
  const { data: w } = useQuery({ queryKey: ['wallet', 'pay'], queryFn: () => get('/finance/wallet', { pageSize: 1 }), enabled: !!order });
  const { data: cfg } = useQuery({ queryKey: ['payment-config'], queryFn: () => get<{ online: 'RAZORPAY' | 'DEMO' | null; keyId: string | null; brand: string }>('/payments/config'), staleTime: 300_000 });
  const toast = useToast();
  const qc = useQueryClient();
  const { refreshUser } = useAuth();
  if (!order) return null;
  const billing = Number(w?.wallet?.billingBalance ?? 0);
  const income = Number(w?.wallet?.balance ?? 0);
  const enough = billing >= Number(order.grandTotal);

  const close = () => { setStage('choose'); setFailMsg(''); setPaidInvoice(null); onClose(); };
  const success = async (invoiceNo: string | null) => {
    await refreshUser();
    await qc.invalidateQueries();
    setPaidInvoice(invoiceNo);
    setStage('paid');
    onPaid?.();
  };

  const payBilling = async () => {
    setBusy('billing');
    try {
      const r = await post(`/orders/${order.id}/pay-billing`);
      toast.success(`Paid ${inr(order.grandTotal)} from your Billing wallet — invoice generated`);
      await success(r?.invoiceNo ?? null);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const payDemo = async () => {
    setBusy('online');
    try {
      const r = await post(`/orders/${order.id}/pay`);
      await success(r?.invoiceNo ?? null);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const payOnline = async () => {
    setBusy('online');
    setFailMsg('');
    try {
      const start = await post(`/orders/${order.id}/pay/start`);
      await loadCheckout();
      setStage('paying');
      const rz = new window.Razorpay!({
        key: start.keyId,
        order_id: start.razorpayOrderId,
        amount: start.amount,
        currency: start.currency,
        name: start.brand,
        description: `Order ${start.orderNo}`,
        prefill: { name: start.name, email: start.email || undefined, contact: start.mobile },
        theme: { color: '#15803d' },
        handler: async (resp: { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string }) => {
          setStage('verifying');
          try {
            const v = await post(`/orders/${order.id}/pay/verify`, resp);
            if (v.status === 'PAID' || v.status === 'ALREADY_PAID') await success(v.order?.invoiceNo ?? null);
            else if (v.status === 'PENDING') { setFailMsg('Your bank has not confirmed the payment yet. We will confirm the order as soon as it does — you do not need to pay again.'); setStage('failed'); }
            else { setFailMsg('The payment was received but could not be used for this order. The office will refund it — no need to do anything.'); setStage('failed'); }
          } catch (e) {
            setFailMsg(`${errMsg(e)} If money was taken from your account, the office will check it — do not pay again.`);
            setStage('failed');
          }
        },
        modal: {
          ondismiss: () => setStage((s) => { if (s === 'paying') { setFailMsg('Payment not completed — no money was taken. Try again or pay from your Billing wallet.'); return 'failed'; } return s; }),
        },
      });
      rz.on('payment.failed', (r: { error?: { description?: string } }) => {
        post(`/orders/${order.id}/pay/failed`, { razorpay_order_id: start.razorpayOrderId, description: r?.error?.description }).catch(() => undefined);
        setFailMsg(`Payment not completed${r?.error?.description ? ` (${r.error.description})` : ''} — no money was taken. Try again or pay from your Billing wallet.`);
      });
      rz.open();
    } catch (e) {
      toast.error(errMsg(e));
      setStage('choose');
    } finally {
      setBusy(false);
    }
  };

  if (stage === 'verifying' || stage === 'paying') {
    return (
      <Modal open onClose={() => undefined} title="Payment in progress" size="sm">
        <div className="flex flex-col items-center gap-3 py-6 text-center text-sm">
          <Loader2 className="h-10 w-10 animate-spin text-brand-600" />
          <p className="font-semibold">Payment in progress… do not close this page.</p>
          <p className="text-slate-500">{stage === 'paying' ? 'Finish the payment in the Razorpay window.' : 'Confirming your payment with the bank.'}</p>
        </div>
      </Modal>
    );
  }
  if (stage === 'paid') {
    return (
      <Modal open onClose={close} title="Payment successful" size="sm"
        footer={<>{paidInvoice && <Button variant="outline" icon={<FileText className="h-4 w-4" />} onClick={() => openAuthed(`/orders/${order.id}/invoice`)}>View invoice</Button>}<Button onClick={close}>Done</Button></>}>
        <div className="flex flex-col items-center gap-2 py-4 text-center text-sm">
          <CheckCircle2 className="h-12 w-12 text-brand-600" />
          <p className="text-base font-semibold">{inr(order.grandTotal)} paid for order {order.orderNo}</p>
          {paidInvoice && <p className="text-slate-600">Invoice <b>{paidInvoice}</b> · {bv(order.bvTotal)} BV added</p>}
        </div>
      </Modal>
    );
  }

  return (
    <Modal open onClose={close} title={stage === 'failed' ? 'Payment not completed' : 'Complete payment'} size="sm"
      footer={<>
        <Button variant="ghost" onClick={close}>Pay later</Button>
        {cfg?.online === 'RAZORPAY' && <Button loading={busy === 'online'} disabled={!!busy} onClick={payOnline} icon={<CreditCard className="h-4 w-4" />}>{stage === 'failed' ? 'Try again' : `Pay ${inr(order.grandTotal)} now`}</Button>}
        {cfg?.online === 'DEMO' && <Button variant="outline" loading={busy === 'online'} disabled={!!busy} onClick={payDemo} icon={<CreditCard className="h-4 w-4" />}>Pay {inr(order.grandTotal)} (demo)</Button>}
      </>}>
      <div className="space-y-3 text-sm">
        {stage === 'failed' && <div className="flex items-start gap-2 rounded-xl bg-red-50 p-3 text-red-800"><XCircle className="mt-0.5 h-4 w-4 shrink-0" />{failMsg}</div>}
        <div className="rounded-xl bg-slate-50 p-4">
          <div className="flex justify-between"><span className="text-slate-500">Order</span><b>{order.orderNo}</b></div>
          <div className="mt-1 flex justify-between"><span className="text-slate-500">Type</span><b>{order.type}</b></div>
          <div className="mt-1 flex justify-between"><span className="text-slate-500">Taxable value</span><span>{inr(order.subTotal, 2)}</span></div>
          <div className="mt-1 flex justify-between"><span className="text-slate-500">GST (included)</span><span>{inr(order.gstTotal, 2)}</span></div>
          <div className="mt-2 flex justify-between border-t border-slate-200 pt-2 text-base"><span className="font-semibold">Total</span><b>{inr(order.grandTotal)}</b></div>
          <div className="mt-1 flex justify-between"><span className="text-slate-500">Business volume</span><b className="text-brand-700">{bv(order.bvTotal)} BV</b></div>
        </div>
        <div className="rounded-xl border border-brand-200 bg-brand-50/60 p-3">
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm"><b>Billing wallet</b><span className="block text-xs text-slate-500">Available {inr(billing, 2)}</span></span>
            <Button size="sm" variant={cfg?.online ? 'secondary' : 'primary'} loading={busy === 'billing'} disabled={!enough || !!busy} onClick={payBilling} icon={<WalletCards className="h-4 w-4" />}>Pay from Billing wallet</Button>
          </div>
          {w && !enough && <p className="mt-2 text-xs text-slate-600">Not enough in your Billing wallet.{income > 0 && <> <button className="link font-semibold" onClick={() => setMoveOpen(true)}>Use {inr(income, 2)} from your Income wallet →</button> ·</>} <Link className="link" to="/app/add-fund" onClick={close}>Add fund →</Link></p>}
          <IncomeToBillingModal open={moveOpen} onClose={() => setMoveOpen(false)} suggest={Number(order.grandTotal) - billing} />
        </div>
        {cfg?.online === 'RAZORPAY' && <p className="flex items-start gap-2 text-xs text-slate-500"><ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-brand-600" />Secure payment by Razorpay: UPI, cards, net banking and wallets. Your card / UPI details are never stored by us.</p>}
        {cfg?.online === 'DEMO' && <p className="flex items-start gap-2 text-xs text-slate-500"><ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />Demo mode: no money is charged. The live site uses Razorpay.</p>}
        {cfg && !cfg.online && <p className="text-xs text-slate-500">Online payment is not available right now. Pay from your Billing wallet, or pay at the office or a franchise.</p>}
      </div>
    </Modal>
  );
}
