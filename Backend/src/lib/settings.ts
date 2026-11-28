import { prisma } from './prisma';

export interface PlanSettings {
  pairRates: { FULL_FULL: number; DEFAULT: number };
  caps: { day: number; week: number; month: number };
  capOverflow: 'FLUSH' | 'CARRY';
  specialBonus: { amount: number; fromRankId: number };
  deductions: { tdsPercent: number | null; adminChargePercent: number };
  withdrawal: { minAmount: number; maxAmount: number; allowedDays: string[]; enforceDays: boolean };
  /**
   * Member moves money from the INCOME wallet to the BILLING wallet to shop / activate.
   * Old admin credits still lying in the Income wallet move free; earnings are paid out like a withdrawal
   * (TDS + admin charge when applyDeductions) and the net lands in the Billing wallet.
   */
  incomeToBilling: { enabled: boolean; applyDeductions: boolean; requireKyc: boolean; minAmount: number };
  /** Daily royalty: poolPercent % of each IST day's turnover shared equally among distributors with minDirects directs */
  royalty: RoyaltySettings;
  /** "Add fund": the company account members pay into (shown on the member's Add Fund page) */
  fund: { companyAccount: FundCompanyAccount };
  /** Seller details printed on every GST invoice (Plan settings → Company & invoice) */
  company: CompanySettings;
  /**
   * Orders: unpaid orders older than autoCancelUnpaidDays are cancelled by the daily job (0 = never).
   * buyForOthers: a member may place an order for another member's ID, paid from their own Billing wallet —
   * ANY member, only their DOWNLINE (placement team or own directs), or OFF.
   * checkCompanyStock: refuse office-counter / shop-for-others orders when company stock is not enough
   * (off by default — the member's own Shop never checked stock, so stock may not be kept up to date).
   */
  orders: { autoCancelUnpaidDays: number; buyForOthers: 'ANY' | 'DOWNLINE' | 'OFF'; checkCompanyStock: boolean; customPackageProducts: boolean };
  placement: { mode: string };
  coolingOffDays: number;
  payoutAlertPercent: number;
  makerChecker: boolean;
  features: Record<string, boolean>;
  autopool: AutopoolSettings;
  [k: string]: unknown;
}

export interface RoyaltySettings {
  poolPercent: number;
  minDirects: number;
  directsMustBeActive: boolean;
  memberMustBeActive: boolean;
  excludeCompanyId: boolean;
  turnoverBase: 'TAXABLE' | 'GRAND_TOTAL' | 'BV';
  excludeBillingWalletOrders: boolean;
  maxPerMemberPerDay: number | null;
  carryForwardUnpaid: boolean;
  /** IST date 'YYYY-MM-DD' of the first day that can be paid. Set automatically when the switch is turned on. */
  startDate: string | null;
}

export const DEFAULT_ROYALTY: RoyaltySettings = {
  poolPercent: 10,
  minDirects: 2,
  directsMustBeActive: true,
  memberMustBeActive: true,
  excludeCompanyId: true,
  turnoverBase: 'TAXABLE',
  excludeBillingWalletOrders: false,
  maxPerMemberPerDay: null,
  carryForwardUnpaid: false,
  startDate: null,
};

export interface FundCompanyAccount {
  accountName: string;
  bankName: string;
  accountNumber: string;
  ifsc: string;
  upiId: string;
  note: string;
}

export interface CompanySettings {
  legalName: string;
  tagline: string;
  gstin: string;
  cin: string;
  addressLine1: string;
  addressLine2: string;
  city: string;
  /** state name, e.g. "Uttar Pradesh" — decides CGST + SGST or IGST */
  state: string;
  pincode: string;
  phone: string;
  email: string;
  bankName: string;
  accountName: string;
  accountNumber: string;
  ifsc: string;
  invoiceFooter: string;
  signatory: string;
}

export const DEFAULT_COMPANY: CompanySettings = {
  legalName: 'Navarth Wellness Pvt. Ltd.',
  tagline: 'Jiyo Zindagi Shaan Se',
  gstin: '',
  cin: '',
  addressLine1: '',
  addressLine2: '',
  city: '',
  state: '',
  pincode: '',
  phone: '',
  email: '',
  bankName: '',
  accountName: '',
  accountNumber: '',
  ifsc: '',
  invoiceFooter: 'Goods once sold can be returned within the cooling-off period as per the company return policy.',
  signatory: '',
};

export interface AutopoolLevel {
  level: number;        // 1..9
  income: number;       // ₹ paid once when this level is complete
  conditionBv: number;  // repurchase BV the member must have on their own ID
}
export interface AutopoolSettings {
  /** CUMULATIVE: level n needs the SUM of the level 1..n conditions (a fresh repurchase per level).
   *  THRESHOLD: level n needs total repurchase BV >= the level n figure. */
  conditionMode: 'CUMULATIVE' | 'THRESHOLD';
  /** Put a member in the pool automatically when their joining package is paid */
  autoEnterOnActivation: boolean;
  levels: AutopoolLevel[];
}

/** From the "आटोपुल नॉनवर्किंग – 1 से 9 तक" plan sheet: team 4^n, ₹100 per position, repurchase BV doubles each level. */
export const DEFAULT_AUTOPOOL: AutopoolSettings = {
  conditionMode: 'CUMULATIVE',
  autoEnterOnActivation: true,
  levels: [
    { level: 1, income: 400, conditionBv: 20 },
    { level: 2, income: 1600, conditionBv: 40 },
    { level: 3, income: 6400, conditionBv: 80 },
    { level: 4, income: 25600, conditionBv: 160 },
    { level: 5, income: 102400, conditionBv: 320 },
    { level: 6, income: 409600, conditionBv: 640 },
    { level: 7, income: 1638400, conditionBv: 1280 },
    { level: 8, income: 6553600, conditionBv: 2560 },
    { level: 9, income: 26214400, conditionBv: 5120 },
  ],
};

export const DEFAULT_SETTINGS: PlanSettings = {
  pairRates: { FULL_FULL: 400, DEFAULT: 200 },
  caps: { day: 30, week: 210, month: 840 },
  capOverflow: 'FLUSH',
  specialBonus: { amount: 200000, fromRankId: 8 },
  // from the Terms & Conditions slide: TDS 2%, admin charges 3% (confirm the TDS rate with your CA)
  deductions: { tdsPercent: 2, adminChargePercent: 3 },
  royalty: DEFAULT_ROYALTY,
  withdrawal: { minAmount: 500, maxAmount: 50000, allowedDays: ['MON', 'THU'], enforceDays: false },
  incomeToBilling: { enabled: true, applyDeductions: true, requireKyc: true, minAmount: 100 },
  fund: { companyAccount: { accountName: 'Navarth Wellness Pvt. Ltd.', bankName: '', accountNumber: '', ifsc: '', upiId: '', note: 'Write your distributor ID in the payment remarks.' } },
  company: DEFAULT_COMPANY,
  orders: { autoCancelUnpaidDays: 7, buyForOthers: 'ANY', checkCompanyStock: false, customPackageProducts: true },
  placement: { mode: 'SPONSOR_CHOOSES_SIDE_EXTREME' },
  coolingOffDays: 30,
  payoutAlertPercent: 50,
  makerChecker: true,
  features: {
    retailProfitReport: true,
    leadershipBonus: false,
    royaltyCto: false, // = "Daily royalty" on/off
    levelReward: false,
    jeevanSuraksha: false,
    autopool: false,
    directReturnViaCto: false,
  },
  autopool: DEFAULT_AUTOPOOL,
};

export async function getSettings(): Promise<{ version: number; values: PlanSettings }> {
  const row = await prisma.planSetting.findFirst({ where: { effectiveFrom: { lte: new Date() } }, orderBy: { version: 'desc' } });
  const v = (row?.values ?? {}) as Partial<PlanSettings>;
  return {
    version: row?.version ?? 0,
    values: {
      ...DEFAULT_SETTINGS,
      ...v,
      pairRates: { ...DEFAULT_SETTINGS.pairRates, ...v.pairRates },
      caps: { ...DEFAULT_SETTINGS.caps, ...v.caps },
      deductions: { ...DEFAULT_SETTINGS.deductions, ...v.deductions },
      withdrawal: { ...DEFAULT_SETTINGS.withdrawal, ...v.withdrawal },
      incomeToBilling: { ...DEFAULT_SETTINGS.incomeToBilling, ...v.incomeToBilling },
      royalty: { ...DEFAULT_ROYALTY, ...v.royalty },
      fund: { ...DEFAULT_SETTINGS.fund, ...v.fund, companyAccount: { ...DEFAULT_SETTINGS.fund.companyAccount, ...v.fund?.companyAccount } },
      specialBonus: { ...DEFAULT_SETTINGS.specialBonus, ...v.specialBonus },
      company: { ...DEFAULT_COMPANY, ...v.company },
      orders: { ...DEFAULT_SETTINGS.orders, ...v.orders },
      features: { ...DEFAULT_SETTINGS.features, ...v.features },
      autopool: {
        ...DEFAULT_AUTOPOOL,
        ...v.autopool,
        levels: v.autopool?.levels?.length ? v.autopool.levels : DEFAULT_AUTOPOOL.levels,
      },
    },
  };
}
