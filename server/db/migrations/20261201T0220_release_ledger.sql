-- A release slot stays held until its owner completes it or an operator clears it.
-- lease_until is a diagnostic deadline and never confers ownership.
CREATE SCHEMA IF NOT EXISTS docslurp_deploy;
REVOKE ALL ON SCHEMA docslurp_deploy FROM PUBLIC;

CREATE TABLE IF NOT EXISTS docslurp_deploy.release_ledger (
  holder text PRIMARY KEY CHECK (holder ~ '^[a-zA-Z0-9_-]{8,128}$'),
  owner_proof bytea NOT NULL,
  source text NOT NULL CHECK (source IN ('local', 'actions')),
  candidate_sha text NOT NULL CHECK (candidate_sha ~ '^[a-f0-9]{40}$'),
  candidate_images jsonb NOT NULL CHECK (jsonb_typeof(candidate_images) = 'object' AND octet_length(candidate_images::text) <= 4096),
  previous_images jsonb NOT NULL CHECK (jsonb_typeof(previous_images) = 'object' AND octet_length(previous_images::text) <= 16384),
  previous_parser_env jsonb NOT NULL CHECK (jsonb_typeof(previous_parser_env) = 'object' AND octet_length(previous_parser_env::text) <= 4096),
  phase text NOT NULL,
  lease_until timestamptz NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  outcome text CHECK (outcome IN ('success', 'failure', 'cleared')),
  cleared_by text,
  cleared_reason text,
  CHECK ((finished_at IS NULL) = (outcome IS NULL)),
  CHECK ((outcome IS NOT DISTINCT FROM 'cleared') = (cleared_by IS NOT NULL AND cleared_reason IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS docslurp_deploy.release_lock (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  holder text REFERENCES docslurp_deploy.release_ledger(holder)
);
INSERT INTO docslurp_deploy.release_lock (singleton)
  VALUES (true) ON CONFLICT (singleton) DO NOTHING;
REVOKE ALL ON docslurp_deploy.release_lock, docslurp_deploy.release_ledger FROM PUBLIC;


CREATE UNIQUE INDEX IF NOT EXISTS release_ledger_one_open
  ON docslurp_deploy.release_ledger ((true)) WHERE finished_at IS NULL;

CREATE OR REPLACE FUNCTION docslurp_deploy.acquire_release(
  p_holder text, p_proof text, p_source text, p_sha text,
  p_candidate jsonb, p_previous jsonb, p_parser jsonb
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE active text;
BEGIN
  IF p_holder IS NULL OR p_holder !~ '^[a-zA-Z0-9_-]{8,128}$' OR p_proof IS NULL OR p_proof !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Invalid release proof';
  END IF;
  SELECT holder INTO STRICT active FROM docslurp_deploy.release_lock WHERE singleton FOR UPDATE;
  IF active IS NOT NULL THEN
    RETURN active = p_holder AND EXISTS (
      SELECT 1 FROM docslurp_deploy.release_ledger
      WHERE holder = active AND owner_proof = sha256(convert_to(p_proof, 'UTF8'))
        AND source = p_source AND candidate_sha = p_sha
        AND candidate_images = p_candidate AND previous_images = p_previous AND previous_parser_env = p_parser
    );
  END IF;
  INSERT INTO docslurp_deploy.release_ledger
    (holder, owner_proof, source, candidate_sha, candidate_images, previous_images, previous_parser_env, phase, lease_until)
    VALUES (p_holder, sha256(convert_to(p_proof, 'UTF8')), p_source, p_sha, p_candidate, p_previous, p_parser, 'locked',
      clock_timestamp() + interval '4 hours') ON CONFLICT (holder) DO NOTHING;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE docslurp_deploy.release_lock SET holder = p_holder WHERE singleton;
  RETURN true;
END
$$;

CREATE OR REPLACE FUNCTION docslurp_deploy.finish_release(p_holder text, p_proof text, p_outcome text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE active text;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('success', 'failure') THEN
    RAISE EXCEPTION 'Invalid release outcome';
  END IF;
  SELECT holder INTO STRICT active FROM docslurp_deploy.release_lock WHERE singleton FOR UPDATE;
  IF active IS DISTINCT FROM p_holder THEN
    -- A retry after an ambiguous ACK may confirm its own committed result.
    RETURN EXISTS (SELECT 1 FROM docslurp_deploy.release_ledger
      WHERE holder = p_holder AND owner_proof = sha256(convert_to(p_proof, 'UTF8')) AND outcome = p_outcome);
  END IF;
  UPDATE docslurp_deploy.release_ledger SET phase = 'finished', finished_at = clock_timestamp(), outcome = p_outcome
    WHERE holder = p_holder AND owner_proof = sha256(convert_to(p_proof, 'UTF8')) AND finished_at IS NULL;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE docslurp_deploy.release_lock SET holder = NULL WHERE singleton;
  RETURN true;
END
$$;

CREATE OR REPLACE FUNCTION docslurp_deploy.clear_stale_release(p_holder text, p_actor text, p_reason text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE active text;
BEGIN
  IF nullif(btrim(p_actor), '') IS NULL OR nullif(btrim(p_reason), '') IS NULL THEN
    RAISE EXCEPTION 'Stale release clearance requires an actor and reason';
  END IF;
  SELECT holder INTO STRICT active FROM docslurp_deploy.release_lock WHERE singleton FOR UPDATE;
  IF active IS DISTINCT FROM p_holder THEN RETURN false; END IF;
  UPDATE docslurp_deploy.release_ledger SET phase = 'finished', finished_at = clock_timestamp(), outcome = 'cleared',
    cleared_by = p_actor, cleared_reason = p_reason
    WHERE holder = p_holder AND finished_at IS NULL AND lease_until <= clock_timestamp();
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE docslurp_deploy.release_lock SET holder = NULL WHERE singleton;
  RETURN true;
END
$$;

REVOKE ALL ON FUNCTION docslurp_deploy.acquire_release(text, text, text, text, jsonb, jsonb, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION docslurp_deploy.finish_release(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION docslurp_deploy.clear_stale_release(text, text, text) FROM PUBLIC;
