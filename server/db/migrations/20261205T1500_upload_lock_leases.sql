-- Every migration must be safe to run twice and must keep the previous release working
-- (AGENTS.md, docs/releases.md#schema-changes-expand-and-contract).
-- Leases on direct-upload session locks. A holder records its owner token, a generation (fence, +1 per hold), the
-- backend that holds the session's advisory lock, and an expiry it renews while it works. A machine that froze while
-- holding the lock (an autosuspended host) stops renewing; once the lease expires another machine takes the lease over
-- and works without the advisory lock, which the frozen backend keeps. The frozen holder's later writes check the token
-- and are refused.
-- The previous release neither reads nor writes this table and keeps excluding this one through the advisory lock.
CREATE TABLE IF NOT EXISTS upload_lock_leases (
  -- The advisory lock's name: upload:<session id>, or an idempotency lock's name.
  name text PRIMARY KEY,
  owner_token uuid NOT NULL,
  fence bigint NOT NULL DEFAULT 1,
  holder_pid integer,
  -- Set by a takeover, which works without the advisory lock: only such a live lease keeps out a caller that has the
  -- advisory lock. A live lease of an advisory holder whose connection dropped (a crash) never does.
  taken_over boolean NOT NULL DEFAULT false,
  lease_expires_at timestamptz NOT NULL,
  acquired_at timestamptz NOT NULL DEFAULT now()
);
