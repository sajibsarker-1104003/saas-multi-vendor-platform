-- 007: seller onboarding + KYC review (Phase 1).
--
-- sellers.kyc_status stays the one summary the rest of the system reads
-- (PENDING / VERIFIED / REJECTED: checkout and payouts only trust VERIFIED).
-- The details of each attempt live in seller_kyc_submissions; a rejected seller may submit again.
--
-- Privacy: the full ID number (NID, passport, trade licence) is never stored. We keep
--   id_number_last4  so a reviewer can match it against the document, and
--   id_number_hmac   HMAC-SHA256 with a server secret, to catch one ID behind several sellers.
-- A plain sha256 of a 10-17 digit NID could be brute-forced, which is why it is an HMAC.

-- Who owns the store: the login (JWT sub) that applied. users/tenant_memberships need a users row,
-- which app_user cannot create (migration 005), so ownership is recorded here for now.
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS owner_sub VARCHAR(255);
CREATE UNIQUE INDEX IF NOT EXISTS sellers_one_store_per_owner
  ON sellers (tenant_id, owner_sub) WHERE owner_sub IS NOT NULL;

CREATE TABLE IF NOT EXISTS seller_kyc_submissions (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  seller_id UUID NOT NULL REFERENCES sellers(id),
  status VARCHAR(20) NOT NULL DEFAULT 'SUBMITTED'
    CHECK (status IN ('SUBMITTED', 'APPROVED', 'REJECTED')),
  legal_name VARCHAR(255) NOT NULL CHECK (length(trim(legal_name)) >= 2),
  business_type VARCHAR(20) NOT NULL CHECK (business_type IN ('INDIVIDUAL', 'COMPANY')),
  id_type VARCHAR(20) NOT NULL CHECK (id_type IN ('NID', 'PASSPORT', 'TRADE_LICENSE')),
  id_number_last4 VARCHAR(4) NOT NULL,
  id_number_hmac VARCHAR(64) NOT NULL,
  payout_account_ref VARCHAR(255),
  submitted_by VARCHAR(255) NOT NULL,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_by VARCHAR(255),
  reviewed_at TIMESTAMPTZ,
  rejection_reason VARCHAR(500),
  -- a decision always records who and when; a rejection always says why
  CHECK ((status = 'SUBMITTED') = (reviewed_at IS NULL)),
  CHECK (status <> 'REJECTED' OR rejection_reason IS NOT NULL),
  -- four-eyes: the applicant cannot approve their own store
  CHECK (reviewed_by IS NULL OR reviewed_by <> submitted_by)
);

-- At most one open submission per seller.
CREATE UNIQUE INDEX IF NOT EXISTS kyc_one_open_submission
  ON seller_kyc_submissions (seller_id) WHERE status = 'SUBMITTED';
CREATE INDEX IF NOT EXISTS kyc_review_queue
  ON seller_kyc_submissions (tenant_id, status, submitted_at);
CREATE INDEX IF NOT EXISTS kyc_id_hmac
  ON seller_kyc_submissions (tenant_id, id_number_hmac);

ALTER TABLE seller_kyc_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE seller_kyc_submissions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON seller_kyc_submissions;
CREATE POLICY tenant_isolation ON seller_kyc_submissions
  USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

-- No DELETE: KYC history is an audit trail.
GRANT SELECT, INSERT, UPDATE ON seller_kyc_submissions TO app_user;
