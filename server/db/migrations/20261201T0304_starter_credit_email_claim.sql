-- Keep the per-user claim for org recreation and verified-email changes. The
-- second, deliberately unlinked claim survives deletion of the account itself.
CREATE TABLE IF NOT EXISTS starter_credit_email_claims (
  email_hash bytea PRIMARY KEY CHECK (octet_length(email_hash) = 32),
  claimed_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION starter_credit_email_domain(p_email text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT rtrim(lower(split_part(btrim(p_email, E' \t\r\n'), '@', -1)), '.');
$$;

CREATE OR REPLACE FUNCTION starter_credit_email_hash(p_email text) RETURNS bytea
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT sha256(convert_to(
    CASE WHEN starter_credit_email_domain(p_email) IN ('gmail.com', 'googlemail.com')
      THEN replace(split_part(split_part(lower(btrim(p_email, E' \t\r\n')), '@', 1), '+', 1), '.', '') || '@gmail.com'
      ELSE regexp_replace(lower(btrim(p_email, E' \t\r\n')), '\\.+$', '')
    END, 'UTF8'));
$$;

-- Historical deletions already scrubbed their email. Every surviving legacy
-- claim can be protected without changing any previously issued credit.
INSERT INTO starter_credit_email_claims (email_hash, claimed_at)
SELECT starter_credit_email_hash(u.email), min(c.claimed_at)
FROM starter_credit_claims c JOIN "user" u ON u.id = c.user_id
WHERE u.deleted_at IS NULL
GROUP BY 1
ON CONFLICT (email_hash) DO NOTHING;

-- Preserve the existing ledger reason, pool source and balance notification.
CREATE OR REPLACE FUNCTION issue_personal_starter_credit(p_org_id text, p_expected_email_hash bytea DEFAULT NULL) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
  owner_id text;
  owner_email_hash bytea;
  ledger_id text;
BEGIN
  SELECT o.personal_owner_user_id, starter_credit_email_hash(u.email)
  INTO owner_id, owner_email_hash
  FROM organizations o JOIN "user" u ON u.id = o.personal_owner_user_id
  WHERE o.id = p_org_id AND o.is_personal AND o.deleted_at IS NULL AND u.deleted_at IS NULL
    AND (p_expected_email_hash IS NULL OR u."emailVerified")
  FOR NO KEY UPDATE OF o;
  IF NOT FOUND OR (p_expected_email_hash IS NOT NULL AND owner_email_hash <> p_expected_email_hash)
    OR EXISTS (SELECT 1 FROM starter_credit_claims WHERE user_id = owner_id) THEN
    RETURN false;
  END IF;

  INSERT INTO starter_credit_email_claims (email_hash) VALUES (owner_email_hash)
  ON CONFLICT (email_hash) DO NOTHING;
  IF NOT FOUND THEN
    -- The first address already claimed. Changing the account's email or
    -- recreating its organization must not give it a new onboarding attempt.
    INSERT INTO starter_credit_claims (user_id) VALUES (owner_id) ON CONFLICT (user_id) DO NOTHING;
    RETURN false;
  END IF;

  INSERT INTO starter_credit_claims (user_id) VALUES (owner_id);
  INSERT INTO credit_ledger (id, user_id, org_id, delta, reason, metadata)
  VALUES (gen_random_uuid()::text, owner_id, p_org_id, 1.00, 'new-account-starter-credit',
    jsonb_build_object('orgId', p_org_id, 'source', 'account-onboarding', 'amountCents', 100))
  RETURNING id INTO ledger_id;
  INSERT INTO credit_grants (org_id, source, external_id, credits, metadata)
  VALUES (p_org_id, 'starter', owner_id, 100, jsonb_build_object('ledgerId', ledger_id));
  UPDATE organizations SET credit_balance_cents = credit_balance_cents + 100, updated_at = now()
  WHERE id = p_org_id;
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION grant_new_account_starter_credit() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM issue_personal_starter_credit(NEW.id);
  RETURN NEW;
END;
$$;
