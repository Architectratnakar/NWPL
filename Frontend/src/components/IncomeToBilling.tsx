import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRightLeft } from 'lucide-react';
import { errMsg, get, post } from '@/api/client';
import { Button, Field, Input, Modal, useToast } from '@/components/ui';
import { inr } from '@/lib/format';

/**
 * Move money from my Income wallet to my Billing wallet (to shop / activate).
 * Old admin credits in the Income wallet move free; earnings are paid out with TDS + admin charge (Plan settings).
 */
export function IncomeToBillingModal({ open, onClose, suggest, onMoved }: { open: boolean; onClose: () => void; suggest?: number; onMoved?: () => void }) {
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const qc = useQueryClient();
  const { data: all } = useQuery({ queryKey: ['income-to-billing', 'all'], queryFn: () => get('/finance/income-to-billing'), enabled: open });
  useEffect(() => {
    if (!open || !all) return;
    const max = Number(all.incomeBalance);
    setAmount(String(Math.min(max, suggest && suggest > 0 ? Math.ceil(suggest) : max) || ''));
  }, [open, all, suggest]);
  const n = Number(amount);
  const { data: p, isFetching } = useQuery({ queryKey: ['income-to-billing', n], queryFn: () => get('/finance/income-to-billing', { amount: n }), enabled: open && n > 0 });
  const tooMuch = all && n > Number(all.incomeBalance);
  const problem = !n || n <= 0 ? 'Enter an amount' : tooMuch ? `Your Income wallet has ${inr(all.incomeBalance, 2)}` : p?.problems?.find((x: string) => Number(p.earnings) > 0 || !(x.startsWith('Minimum') || x.startsWith('₹'))) ?? null;
  const move = async () => {
    setBusy(true);
    try {
      const r = await post('/finance/income-to-billing', { amount: n });
      toast.success(`${inr(r.toBilling, 2)} added to your Billing wallet`);
      await qc.invalidateQueries();
      onMoved?.();
      onClose();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title="Use Income wallet money for shopping" size="sm"
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button loading={busy} disabled={!!problem || isFetching || !p} icon={<ArrowRightLeft className="h-4 w-4" />} onClick={move}>Move {p ? inr(p.toBilling, 2) : ''} to Billing wallet</Button></>}>
      <div className="space-y-3 text-sm">
        <p className="text-slate-600">Income wallet: <b>{inr(all?.incomeBalance, 2)}</b> · Billing wallet: <b>{inr(all?.billingBalance, 2)}</b></p>
        <Field label="Amount to take from the Income wallet (₹)"><Input type="number" min={1} step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
        {p && n > 0 && (
          <div className="space-y-1 rounded-xl bg-slate-50 p-3">
            {Number(p.freePart) > 0 && <div className="flex justify-between"><span>Admin credits (move free)</span><b>{inr(p.freePart, 2)}</b></div>}
            {Number(p.earnings) > 0 && <>
              <div className="flex justify-between"><span>Your earnings</span><span>{inr(p.earnings, 2)}</span></div>
              {p.applyDeductions && <>
                <div className="flex justify-between text-slate-500"><span>− TDS ({p.tdsPercent ?? 0}%)</span><span>{inr(p.tds, 2)}</span></div>
                <div className="flex justify-between text-slate-500"><span>− Admin charge ({p.adminChargePercent}%)</span><span>{inr(p.adminCharge, 2)}</span></div>
              </>}
            </>}
            <div className="flex justify-between border-t border-slate-200 pt-1 text-base"><span className="font-semibold">Added to Billing wallet</span><b className="text-brand-700">{inr(p.toBilling, 2)}</b></div>
          </div>
        )}
        {problem && <p className="font-semibold text-red-600">{problem}</p>}
        <p className="text-xs text-slate-500">Billing wallet money is for orders only and can’t be moved back or withdrawn. Earnings are paid out like a withdrawal (TDS is deducted and shown on your TDS statement).</p>
      </div>
    </Modal>
  );
}
