-- Preserve attribution and reservation history across membership changes.
-- Organization references are opaque historical identifiers, never access grants.
CREATE TABLE IF NOT EXISTS referral_issuers (
  org_id text PRIMARY KEY,
  code text UNIQUE NOT NULL,
  member_sharing boolean NOT NULL DEFAULT false
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS referral_claims (
  customer_key text PRIMARY KEY,
  recipient_id text UNIQUE NOT NULL,
  issuer_id text NOT NULL REFERENCES referral_issuers(org_id),
  code text NOT NULL,
  welcome boolean NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('claimed','reserved','holding','awarded','review','ineligible','declined')),
  reservation_id text UNIQUE,
  amount_cents integer,
  checkout_attempts integer NOT NULL DEFAULT 0 CHECK (checkout_attempts >= 0),
  payment_id text UNIQUE,
  awarded_at timestamptz,
  CHECK (issuer_id <> recipient_id),
  CHECK ((reservation_id IS NULL) = (amount_cents IS NULL)),
  CHECK (status NOT IN ('reserved','holding','awarded','review') OR reservation_id IS NOT NULL),
  CHECK (status <> 'awarded' OR (payment_id IS NOT NULL AND awarded_at IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS referral_claims_issuer_idx ON referral_claims (issuer_id, status);
