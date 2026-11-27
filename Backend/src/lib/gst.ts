/**
 * GST helpers: Indian states with GST state codes, per-line tax on GST-inclusive prices,
 * CGST + SGST (same state) or IGST (other state), and the amount in words.
 */
import { Prisma } from '@prisma/client';

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);

export const STATES: { code: string; name: string; alt?: string[] }[] = [
  { code: '01', name: 'Jammu and Kashmir', alt: ['jk', 'j&k'] },
  { code: '02', name: 'Himachal Pradesh', alt: ['hp'] },
  { code: '03', name: 'Punjab', alt: ['pb'] },
  { code: '04', name: 'Chandigarh', alt: ['ch'] },
  { code: '05', name: 'Uttarakhand', alt: ['uk', 'uttaranchal'] },
  { code: '06', name: 'Haryana', alt: ['hr'] },
  { code: '07', name: 'Delhi', alt: ['dl', 'new delhi', 'nct of delhi'] },
  { code: '08', name: 'Rajasthan', alt: ['rj'] },
  { code: '09', name: 'Uttar Pradesh', alt: ['up'] },
  { code: '10', name: 'Bihar', alt: ['br'] },
  { code: '11', name: 'Sikkim', alt: ['sk'] },
  { code: '12', name: 'Arunachal Pradesh', alt: ['ar'] },
  { code: '13', name: 'Nagaland', alt: ['nl'] },
  { code: '14', name: 'Manipur', alt: ['mn'] },
  { code: '15', name: 'Mizoram', alt: ['mz'] },
  { code: '16', name: 'Tripura', alt: ['tr'] },
  { code: '17', name: 'Meghalaya', alt: ['ml'] },
  { code: '18', name: 'Assam', alt: ['as'] },
  { code: '19', name: 'West Bengal', alt: ['wb'] },
  { code: '20', name: 'Jharkhand', alt: ['jh'] },
  { code: '21', name: 'Odisha', alt: ['od', 'orissa'] },
  { code: '22', name: 'Chhattisgarh', alt: ['cg', 'chattisgarh'] },
  { code: '23', name: 'Madhya Pradesh', alt: ['mp'] },
  { code: '24', name: 'Gujarat', alt: ['gj'] },
  { code: '26', name: 'Dadra and Nagar Haveli and Daman and Diu', alt: ['dnhdd', 'daman and diu', 'dadra and nagar haveli'] },
  { code: '27', name: 'Maharashtra', alt: ['mh'] },
  { code: '29', name: 'Karnataka', alt: ['ka'] },
  { code: '30', name: 'Goa', alt: ['ga'] },
  { code: '31', name: 'Lakshadweep', alt: ['ld'] },
  { code: '32', name: 'Kerala', alt: ['kl'] },
  { code: '33', name: 'Tamil Nadu', alt: ['tn'] },
  { code: '34', name: 'Puducherry', alt: ['py', 'pondicherry'] },
  { code: '35', name: 'Andaman and Nicobar Islands', alt: ['an'] },
  { code: '36', name: 'Telangana', alt: ['ts', 'tg'] },
  { code: '37', name: 'Andhra Pradesh', alt: ['ap'] },
  { code: '38', name: 'Ladakh', alt: ['la'] },
];

const norm = (s: string) => s.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');

/** "Uttar Pradesh", "UP", "uttar pradesh ", "09" → { code: '09', name: 'Uttar Pradesh' }. Unknown → null. */
export function findState(input: unknown): { code: string; name: string } | null {
  if (typeof input !== 'string' || !input.trim()) return null;
  const t = input.trim();
  if (/^\d{1,2}$/.test(t)) {
    const s = STATES.find((x) => x.code === t.padStart(2, '0'));
    return s ? { code: s.code, name: s.name } : null;
  }
  const n = norm(t);
  const s = STATES.find((x) => norm(x.name) === n || (x.alt ?? []).some((a) => norm(a) === n));
  return s ? { code: s.code, name: s.name } : null;
}

/** State from a GSTIN (first 2 digits) */
export const stateFromGstin = (gstin?: string | null) => (gstin && /^\d{2}/.test(gstin) ? findState(gstin.slice(0, 2)) : null);

export const GSTIN_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

export interface TaxLineInput { qty: number; unitPrice: Prisma.Decimal.Value; gstRate: Prisma.Decimal.Value; weight?: number }
export interface TaxLine { qty: number; gross: Prisma.Decimal; taxable: Prisma.Decimal; tax: Prisma.Decimal; rate: Prisma.Decimal }

/**
 * Tax per line for a GST-inclusive bill of `grandTotal`.
 *  - Line gross = unitPrice × qty. If all lines are 0 (an old package order), the total is shared by `weight` (or qty).
 *  - Any paise left over from rounding go to the last line, so the lines always add up to the grand total exactly.
 *  - taxable = gross ÷ (1 + rate), rounded to paise; tax = gross − taxable.
 */
export function taxLines(items: TaxLineInput[], grandTotal: Prisma.Decimal.Value): TaxLine[] {
  if (!items.length) return [];
  const grand = D(grandTotal);
  let gross = items.map((i) => D(i.unitPrice).mul(i.qty));
  const sum = gross.reduce((a, g) => a.add(g), D(0));
  if (sum.lte(0) && grand.gt(0)) {
    const w = items.map((i) => (i.weight && i.weight > 0 ? i.weight : i.qty));
    const tw = w.reduce((a, b) => a + b, 0) || 1;
    gross = w.map((x) => grand.mul(x).div(tw).toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN));
  }
  const diff = grand.sub(gross.reduce((a, g) => a.add(g), D(0)));
  gross[gross.length - 1] = gross[gross.length - 1].add(diff);
  return items.map((i, k) => {
    const rate = D(i.gstRate);
    const taxable = gross[k].div(D(1).add(rate.div(100))).toDecimalPlaces(2);
    return { qty: i.qty, gross: gross[k], taxable, tax: gross[k].sub(taxable), rate };
  });
}

export function taxTotals(lines: TaxLine[]) {
  return {
    taxable: lines.reduce((a, l) => a.add(l.taxable), D(0)),
    tax: lines.reduce((a, l) => a.add(l.tax), D(0)),
    gross: lines.reduce((a, l) => a.add(l.gross), D(0)),
  };
}

/** Tax split: same state → CGST + SGST (half each, any odd paisa to SGST); other state → IGST. */
export function splitTax(tax: Prisma.Decimal.Value, interState: boolean) {
  const t = D(tax);
  if (interState) return { cgst: D(0), sgst: D(0), igst: t };
  const cgst = t.div(2).toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN);
  return { cgst, sgst: t.sub(cgst), igst: D(0) };
}

/** Summary by GST rate */
export function taxByRate(lines: TaxLine[], interState: boolean) {
  const m = new Map<string, { rate: Prisma.Decimal; taxable: Prisma.Decimal; tax: Prisma.Decimal }>();
  for (const l of lines) {
    const k = l.rate.toString();
    const r = m.get(k) ?? { rate: l.rate, taxable: D(0), tax: D(0) };
    r.taxable = r.taxable.add(l.taxable);
    r.tax = r.tax.add(l.tax);
    m.set(k, r);
  }
  return [...m.values()].sort((a, b) => a.rate.cmp(b.rate)).map((r) => ({ ...r, ...splitTax(r.tax, interState) }));
}

const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
const two = (n: number) => (n < 20 ? ONES[n] : `${TENS[Math.floor(n / 10)]}${n % 10 ? ' ' + ONES[n % 10] : ''}`);
const three = (n: number) => [n >= 100 ? `${ONES[Math.floor(n / 100)]} Hundred` : '', two(n % 100)].filter(Boolean).join(' ');

/** Indian numbering: 1,25,430.50 → "Rupees One Lakh Twenty Five Thousand Four Hundred Thirty and Fifty Paise Only" */
export function amountInWords(amount: Prisma.Decimal.Value) {
  const a = D(amount).abs().toDecimalPlaces(2);
  let r = Math.floor(a.toNumber());
  const p = Math.round(a.sub(r).mul(100).toNumber());
  const parts: string[] = [];
  const crore = Math.floor(r / 10_000_000); r %= 10_000_000;
  const lakh = Math.floor(r / 100_000); r %= 100_000;
  const thousand = Math.floor(r / 1000); r %= 1000;
  if (crore) parts.push(`${crore >= 100 ? three(crore) : two(crore)} Crore`);
  if (lakh) parts.push(`${two(lakh)} Lakh`);
  if (thousand) parts.push(`${two(thousand)} Thousand`);
  if (r) parts.push(three(r));
  const rupees = parts.join(' ') || 'Zero';
  return `Rupees ${rupees}${p ? ` and ${two(p)} Paise` : ''} Only`;
}
