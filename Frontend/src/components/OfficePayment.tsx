import { Field, Input, Select } from '@/components/ui';

export type OfficeMode = 'CASH' | 'UPI' | 'CARD' | 'BANK' | 'CHEQUE' | 'BILLING_WALLET';
export interface OfficePay { mode: OfficeMode | ''; reference: string; paidOn: string; bank: string; note: string }
export const emptyPay = (): OfficePay => ({ mode: '', reference: '', paidOn: new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10), bank: '', note: '' });

export const MODE_LABEL: Record<OfficeMode, string> = { CASH: 'Cash', UPI: 'UPI', CARD: 'Card', BANK: 'Bank transfer (NEFT / IMPS / RTGS)', CHEQUE: 'Cheque', BILLING_WALLET: 'Billing wallet' };

/** Same rules as the server (services/officeBilling.ts → checkOfficePayment); returns the first problem or null */
export function payProblem(p: OfficePay): string | null {
  const ref = p.reference.replace(/\s+/g, '').toUpperCase();
  const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  switch (p.mode) {
    case '': return 'Choose a payment mode';
    case 'UPI': return /^[A-Z0-9]{6,30}$/.test(ref) ? null : 'Enter the UPI reference / UTR (6–30 letters or digits)';
    case 'CARD': return /^\d{12,19}$/.test(ref) ? 'Do not enter the full card number — only the last 4 digits or the approval code' : /^[A-Z0-9]{4,20}$/.test(ref) ? null : 'Enter the last 4 digits or the approval code';
    case 'BANK': return !/^[A-Z0-9]{6,30}$/.test(ref) ? 'Enter the bank UTR (6–30 letters or digits)' : !p.paidOn ? 'Enter the date paid' : p.paidOn > today ? 'The date cannot be in the future' : null;
    case 'CHEQUE': return !/^\d{6,10}$/.test(ref) ? 'Enter the cheque number (6–10 digits)' : p.bank.trim().length < 2 ? 'Enter the bank of the cheque' : !p.paidOn ? 'Enter the cheque date' : p.paidOn > today ? 'The date cannot be in the future' : null;
    default: return null;
  }
}

export const payBody = (p: OfficePay) => ({
  mode: p.mode,
  reference: ['UPI', 'CARD', 'BANK', 'CHEQUE'].includes(p.mode) ? p.reference.replace(/\s+/g, '').toUpperCase() : undefined,
  paidOn: ['BANK', 'CHEQUE'].includes(p.mode) ? p.paidOn : undefined,
  bank: p.mode === 'CHEQUE' ? p.bank.trim() : undefined,
  note: p.note.trim() || undefined,
});

/** Payment mode + the fields each mode needs */
export function OfficePaymentFields({ value, onChange, modes, billingBalance }: { value: OfficePay; onChange: (v: OfficePay) => void; modes: OfficeMode[]; billingBalance?: string }) {
  const set = (k: keyof OfficePay, v: string) => onChange({ ...value, [k]: v });
  const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Field label="Payment mode *" className="sm:col-span-2">
        <Select value={value.mode} placeholder="Choose…" onChange={(e) => onChange({ ...value, mode: e.target.value as OfficeMode, reference: '' })}
          options={modes.map((m) => ({ value: m, label: m === 'BILLING_WALLET' && billingBalance !== undefined ? `${MODE_LABEL[m]} (₹${Number(billingBalance).toLocaleString('en-IN')} available)` : MODE_LABEL[m] }))} />
      </Field>
      {value.mode === 'UPI' && <Field label="UPI reference / UTR *" hint="6–30 letters or digits, from the payment screen"><Input value={value.reference} maxLength={30} onChange={(e) => set('reference', e.target.value)} /></Field>}
      {value.mode === 'CARD' && <Field label="Card last 4 digits or approval code *" hint="Never the full card number"><Input value={value.reference} maxLength={20} onChange={(e) => set('reference', e.target.value)} /></Field>}
      {value.mode === 'BANK' && <>
        <Field label="Bank UTR *"><Input value={value.reference} maxLength={30} onChange={(e) => set('reference', e.target.value)} /></Field>
        <Field label="Date paid *"><Input type="date" max={today} value={value.paidOn} onChange={(e) => set('paidOn', e.target.value)} /></Field>
      </>}
      {value.mode === 'CHEQUE' && <>
        <Field label="Cheque number *"><Input value={value.reference} maxLength={10} inputMode="numeric" onChange={(e) => set('reference', e.target.value.replace(/\D/g, ''))} /></Field>
        <Field label="Bank *"><Input value={value.bank} maxLength={60} onChange={(e) => set('bank', e.target.value)} /></Field>
        <Field label="Cheque date *"><Input type="date" max={today} value={value.paidOn} onChange={(e) => set('paidOn', e.target.value)} /></Field>
      </>}
      {value.mode && <Field label="Note (optional)" className="sm:col-span-2"><Input value={value.note} maxLength={200} placeholder="e.g. Paid at Varanasi office" onChange={(e) => set('note', e.target.value)} /></Field>}
    </div>
  );
}
