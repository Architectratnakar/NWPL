import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Upload } from 'lucide-react';
import { api, get } from '@/api/client';
import { useAuth } from '@/auth/AuthContext';
import { Button, Callout, Field, Input, Modal, Select, Textarea } from '@/components/ui';
import { inr } from '@/lib/format';
import { useAction } from '@/lib/hooks';

const METHODS = [
  { value: 'CASH_DEPOSIT', label: 'Cash (office / bank deposit)' },
  { value: 'UPI', label: 'UPI' },
  { value: 'NEFT', label: 'NEFT' },
  { value: 'IMPS', label: 'IMPS' },
  { value: 'RTGS', label: 'RTGS' },
];
const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

/**
 * Admin raises a fund request FOR a distributor (cash paid at the office, a bank credit the member didn't report…).
 *  - Finance admin raises it  → counts as step 1 (money received) → goes to the Super Admin for final approval
 *  - Super Admin raises it    → Finance verifies (step 1), then the Super Admin approves (step 2);
 *                               with maker-checker off the Super Admin may approve at once
 */
export function RaiseFundModal({ open, onClose, memberCode }: { open: boolean; onClose: () => void; memberCode?: string }) {
  const { hasRole } = useAuth();
  const isSuper = hasRole('ADMIN_SUPER');
  const { data: rules } = useQuery({ queryKey: ['wallet-adjustments', 'rules'], queryFn: () => get('/admin/wallet-adjustments/rules'), enabled: open });
  const [f, setF] = useState({ memberCode: memberCode ?? '', amount: '', method: 'CASH_DEPOSIT', utr: '', paidOn: istToday(), note: '' });
  const [file, setFile] = useState<File | null>(null);
  const [now, setNow] = useState(true);
  const { busy, run } = useAction();
  const canNow = isSuper && rules && !rules.makerChecker;
  const instant = !!canNow && now;
  const utr = f.utr.replace(/\s+/g, '').toUpperCase();
  const amt = Number(f.amount);
  const errs = {
    amount: !f.amount ? null : !/^\d+(\.\d{1,2})?$/.test(f.amount) ? 'At most 2 decimals' : amt < 100 || amt > 200000 ? 'Between ₹100 and ₹2,00,000' : null,
    utr: !f.utr ? null : !/^[A-Z0-9]{6,30}$/.test(utr) ? '6–30 letters or digits' : null,
    file: file && file.size > 5 * 1024 * 1024 ? 'Max 5 MB' : null,
  };
  const ok = f.memberCode.trim() && f.amount && f.utr && f.paidOn && !Object.values(errs).some(Boolean);

  const submit = () => {
    const fd = new FormData();
    fd.append('memberCode', f.memberCode.trim().toUpperCase());
    fd.append('amount', f.amount);
    fd.append('method', f.method);
    fd.append('utr', utr);
    fd.append('paidOn', f.paidOn);
    if (f.note.trim()) fd.append('note', f.note.trim());
    if (instant) fd.append('approveNow', 'true');
    if (file) fd.append('file', file);
    run('raise', () => api.post('/admin/fund-requests', fd), {
      success: instant ? `${inr(amt, 2)} added to ${f.memberCode.toUpperCase()}'s Billing wallet`
        : isSuper ? 'Request raised — Finance must verify it (step 1), then you approve it (step 2)'
          : 'Request raised and verified by you (step 1) — waiting for the Super Admin’s final approval',
      invalidate: ['fund-requests', 'admin-member'],
    }).then((r) => { if (r) { onClose(); setF({ ...f, amount: '', utr: '', note: '' }); setFile(null); } });
  };

  return (
    <Modal open={open} onClose={onClose} title="New fund request for a distributor"
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button loading={busy === 'raise'} disabled={!ok} icon={<Upload className="h-4 w-4" />} onClick={submit}>{instant ? 'Add to Billing wallet now' : 'Raise request'}</Button></>}>
      <div className="space-y-4">
        <Callout tone="info">
          {isSuper
            ? (canNow ? 'Maker-checker is off: you can add it to the Billing wallet at once, or leave it for Finance to verify first.'
              : 'You raise it → a Finance admin verifies the money arrived (step 1) → you give the final approval (step 2).')
            : 'You raise it and it counts as verified by you (step 1: you confirm the money arrived) → the Super Admin gives the final approval (step 2).'}
          {' '}The money goes to the <b>Billing wallet</b>: orders only, cannot be withdrawn.
        </Callout>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Distributor ID *"><Input value={f.memberCode} disabled={!!memberCode} placeholder="NW100849" onChange={(e) => setF({ ...f, memberCode: e.target.value.toUpperCase() })} /></Field>
          <Field label="Amount received (₹) *" error={errs.amount ?? undefined}><Input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value.replace(/[^\d.]/g, '') })} /></Field>
          <Field label="Paid by *"><Select value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })} options={METHODS} /></Field>
          <Field label="Date received *"><Input type="date" value={f.paidOn} max={istToday()} onChange={(e) => setF({ ...f, paidOn: e.target.value })} /></Field>
          <Field label="UTR / receipt number *" error={errs.utr ?? undefined} hint="Bank UTR, or your cash receipt number (e.g. CASH000123). Used only once."><Input value={f.utr} maxLength={40} onChange={(e) => setF({ ...f, utr: e.target.value })} /></Field>
          <Field label="Proof (optional)" error={errs.file ?? undefined} hint="Cash receipt / bank screenshot · JPG, PNG or PDF, max 5 MB">
            <input type="file" accept="image/jpeg,image/png,application/pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} className="block w-full text-sm file:mr-3 file:rounded-lg file:border-0 file:bg-brand-50 file:px-3 file:py-2 file:font-semibold file:text-brand-700" />
          </Field>
          <div className="sm:col-span-2"><Field label="Note"><Textarea value={f.note} maxLength={300} placeholder="e.g. Cash received at Varanasi office, receipt book 12" onChange={(e) => setF({ ...f, note: e.target.value })} /></Field></div>
        </div>
        {canNow && (
          <label className="flex items-start gap-2 rounded-xl bg-brand-50 p-3 text-sm text-brand-900">
            <input type="checkbox" className="mt-0.5 h-4 w-4 accent-brand-700" checked={now} onChange={(e) => setNow(e.target.checked)} />
            <span><b>Add to Billing wallet now</b> — verify and approve in one step (maker-checker is off). The Fund Receipt is issued straight away.</span>
          </label>
        )}
      </div>
    </Modal>
  );
}
