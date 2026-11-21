-- Billing wallet, "Add fund" requests and withdrawal improvements
--
-- ADDITIVE ONLY: nothing existing is changed or removed.
--   * Wallet.billingBalance      — BILLING wallet (admin credits + added funds; orders only, never withdrawn)
--   * WalletTxn.wallet           — which balance a ledger entry moved (INCOME / BILLING); old rows = INCOME
--   * FundRequest                — member "Add fund" requests (Finance verifies, Super Admin approves)
--   * Withdrawal.paidBy / rejectReason and status CANCELLED (member can cancel a new request)
--
-- Written to be SAFE TO RE-RUN (like 20261111090100): every statement checks first whether the
-- object already exists, so a half-finished deploy can simply be retried.

-- ---------- Enums ----------
DO $$ BEGIN
  CREATE TYPE "WalletKind" AS ENUM ('INCOME', 'BILLING');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "FundMethod" AS ENUM ('UPI', 'NEFT', 'IMPS', 'RTGS', 'CASH_DEPOSIT');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "FundRequestStatus" AS ENUM ('SUBMITTED', 'FINANCE_VERIFIED', 'APPROVED', 'REJECTED', 'CANCELLED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TYPE "WithdrawalStatus" ADD VALUE IF NOT EXISTS 'CANCELLED';

-- ---------- Wallet: billing balance ----------
ALTER TABLE "Wallet" ADD COLUMN IF NOT EXISTS "billingBalance" DECIMAL(14,2) NOT NULL DEFAULT 0;

DO $$ BEGIN
  ALTER TABLE "Wallet" ADD CONSTRAINT wallet_billing_non_negative CHECK ("billingBalance" >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ---------- WalletTxn: which wallet moved ----------
-- Adding a column with a default does not UPDATE rows, so the append-only trigger is not touched.
ALTER TABLE "WalletTxn" ADD COLUMN IF NOT EXISTS "wallet" "WalletKind" NOT NULL DEFAULT 'INCOME';

-- ---------- Withdrawal ----------
ALTER TABLE "Withdrawal" ADD COLUMN IF NOT EXISTS "paidBy" TEXT;
ALTER TABLE "Withdrawal" ADD COLUMN IF NOT EXISTS "rejectReason" TEXT;

-- ---------- FundRequest ----------
CREATE TABLE IF NOT EXISTS "FundRequest" (
  "id"           TEXT NOT NULL,
  "memberId"     TEXT NOT NULL,
  "amount"       DECIMAL(14,2) NOT NULL,
  "method"       "FundMethod" NOT NULL,
  "utr"          TEXT NOT NULL,
  "paidOn"       DATE NOT NULL,
  "proofFileKey" TEXT NOT NULL,
  "note"         TEXT,
  "status"       "FundRequestStatus" NOT NULL DEFAULT 'SUBMITTED',
  "financeBy"    TEXT,
  "financeAt"    TIMESTAMP(3),
  "approvedBy"   TEXT,
  "approvedAt"   TIMESTAMP(3),
  "rejectReason" TEXT,
  "rejectedBy"   TEXT,
  "receiptNo"    TEXT,
  "walletTxnId"  TEXT,
  "createdAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"    TIMESTAMP(3) NOT NULL,
  CONSTRAINT "FundRequest_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "FundRequest_utr_key"         ON "FundRequest"("utr");
CREATE UNIQUE INDEX IF NOT EXISTS "FundRequest_receiptNo_key"   ON "FundRequest"("receiptNo");
CREATE UNIQUE INDEX IF NOT EXISTS "FundRequest_walletTxnId_key" ON "FundRequest"("walletTxnId");
CREATE INDEX IF NOT EXISTS "FundRequest_memberId_idx"           ON "FundRequest"("memberId");
CREATE INDEX IF NOT EXISTS "FundRequest_status_createdAt_idx"   ON "FundRequest"("status", "createdAt");

DO $$ BEGIN
  ALTER TABLE "FundRequest" ADD CONSTRAINT "FundRequest_memberId_fkey"
    FOREIGN KEY ("memberId") REFERENCES "Wallet"("memberId") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "FundRequest" ADD CONSTRAINT fundrequest_amount_positive CHECK ("amount" > 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
