import { CreditCard, ShieldCheck, WalletCards } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { get, post, errMsg } from '@/api/client';
import { useAuth } from '@/auth/AuthContext';
import { Button, Modal, useToast } from '@/components/ui';
import { bv, inr } from '@/lib/format';
import { useState } from 'react';

export interface OrderLite { id: string; orderNo: string; type: string; grandTotal: string; gstTotal: string; subTotal: string; bvTotal: string }

/** DEMO payment step. In production this opens the payment gateway (Razorpay / PayU / Cashfree) checkout. */
export default function PayModal({ order, onClose, onPaid }: { order: OrderLite | null; onClose: () => void; onPaid?: () => void }) {
  const [busy, setBusy] = useState<false | 'card' | 'billing'>(false);
  // Billing wallet = admin credits + added funds; it can pay the member's own orders (the income wallet can't)
  const { data: w } = useQuery({ queryKey: ['wallet', 'pay'], queryFn: () => get('/finance/wallet', { pageSize: 1 }), enabled: !!order });
  const toast = useToast();
  const qc = useQueryClient();
  const { refreshUser } = useAuth();
  if (!order) return null;
  const billing = Number(w?.wallet?.billingBalance ?? 0);
  const enough = billing >= Number(order.grandTotal);
  const pay = async (how: 'card' | 'billing') => {
    setBusy(how);
    try {
      await post(how === 'billing' ? `/orders/${order.id}/pay-billing` : `/orders/${order.id}/pay`);
      toast.success(how === 'billing' ? `Paid ${inr(order.grandTotal)} from your Billing wallet — invoice generated` : 'Payment successful — invoice generated');
      await refreshUser();
      await qc.invalidateQueries();
      onPaid?.();
      onClose();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title="Complete payment" size="sm"
      footer={<><Button variant="ghost" onClick={onClose}>Pay later</Button><Button variant="outline" loading={busy === 'card'} disabled={!!busy} onClick={() => pay('card')} icon={<CreditCard className="h-4 w-4" />}>Pay {inr(order.grandTotal)} (demo)</Button></>}>
      <div className="space-y-3 text-sm">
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
            <Button size="sm" loading={busy === 'billing'} disabled={!enough || !!busy} onClick={() => pay('billing')} icon={<WalletCards className="h-4 w-4" />}>Pay from Billing wallet</Button>
          </div>
          {w && !enough && <p className="mt-2 text-xs text-slate-600">Not enough in your Billing wallet. <Link className="link" to="/app/add-fund" onClick={onClose}>Add fund →</Link></p>}
        </div>
        <p className="flex items-start gap-2 text-xs text-slate-500"><ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-brand-600" />Demo mode: no money is charged. In production this button opens the payment gateway and the order is confirmed by its webhook.</p>
      </div>
    </Modal>
  );
}
