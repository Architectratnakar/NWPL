import { describe, expect, it } from 'vitest';
import { amountInWords, findState, splitTax, stateFromGstin, taxByRate, taxLines, taxTotals } from './gst';

describe('GST per line', () => {
  it('mixed 5 % + 18 % order: each line its own rate, totals add up to the rupee', () => {
    const lines = taxLines([{ qty: 2, unitPrice: 525, gstRate: 5 }, { qty: 1, unitPrice: 1180, gstRate: 18 }], 2230);
    expect(lines[0].taxable.toNumber()).toBe(1000);
    expect(lines[0].tax.toNumber()).toBe(50);
    expect(lines[1].taxable.toNumber()).toBe(1000);
    expect(lines[1].tax.toNumber()).toBe(180);
    const t = taxTotals(lines);
    expect(t.gross.toNumber()).toBe(2230);
    expect(t.taxable.add(t.tax).toNumber()).toBe(2230);
    const by = taxByRate(lines, false);
    expect(by.map((r) => r.rate.toNumber())).toEqual([5, 18]);
  });
  it('same state → CGST + SGST half each; other state → IGST', () => {
    const s = splitTax('180.01', false);
    expect(s.cgst.toNumber()).toBe(90);
    expect(s.sgst.toNumber()).toBe(90.01);
    expect(s.igst.toNumber()).toBe(0);
    const i = splitTax(180, true);
    expect(i.igst.toNumber()).toBe(180);
    expect(i.cgst.toNumber()).toBe(0);
  });
  it('old package order (all prices 0): the total is shared by weight, paise go to the last line', () => {
    const lines = taxLines([{ qty: 1, unitPrice: 0, gstRate: 18, weight: 1 }, { qty: 2, unitPrice: 0, gstRate: 12, weight: 2 }], 1000);
    expect(lines.reduce((a, l) => a + l.gross.toNumber(), 0)).toBe(1000);
    expect(lines[0].gross.toNumber()).toBe(333.33);
    expect(lines[1].gross.toNumber()).toBe(666.67);
  });
  it('rounding left-over from package shares goes to the last line', () => {
    const lines = taxLines([{ qty: 3, unitPrice: '333.33', gstRate: 18 }], 1000);
    expect(lines[0].gross.toNumber()).toBe(1000);
  });
});

describe('states and words', () => {
  it('finds states by name, short form, code and GSTIN', () => {
    expect(findState('uttar pradesh')?.code).toBe('09');
    expect(findState('UP')?.name).toBe('Uttar Pradesh');
    expect(findState('27')?.name).toBe('Maharashtra');
    expect(findState('Orissa')?.name).toBe('Odisha');
    expect(findState('Atlantis')).toBe(null);
    expect(stateFromGstin('09ABCDE1234F1Z5')?.name).toBe('Uttar Pradesh');
  });
  it('amount in words, Indian system', () => {
    expect(amountInWords(125430.5)).toBe('Rupees One Lakh Twenty Five Thousand Four Hundred Thirty and Fifty Paise Only');
    expect(amountInWords(12500000)).toBe('Rupees One Crore Twenty Five Lakh Only');
    expect(amountInWords(0)).toBe('Rupees Zero Only');
    expect(amountInWords(2360)).toBe('Rupees Two Thousand Three Hundred Sixty Only');
  });
});
