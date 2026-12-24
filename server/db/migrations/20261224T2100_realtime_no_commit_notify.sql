-- Dashboard revisions no longer send `realtime_changed`.
-- A transaction that has called pg_notify takes Postgres's one global notify lock at
-- commit and holds it through the WAL flush, so every ingestion write that moved a
-- revision committed one at a time: bulk runs queued 40+ sessions behind that lock.
-- The realtime broker never acted on the wake-up: it reads the committed revisions on
-- its own one-second sweep, which already reconciles lost notifications. Revisions,
-- scopes, folding and their transactions are unchanged.
CREATE OR REPLACE FUNCTION realtime_record_change(organization_id text) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE inserted integer;
BEGIN
  INSERT INTO public.realtime_revision_counters(org_id,scope,revision,transaction_id)
  VALUES(organization_id,'',1,txid_current()) ON CONFLICT(org_id,scope,transaction_id) DO NOTHING;
  GET DIAGNOSTICS inserted = ROW_COUNT;
  IF inserted=0 THEN RETURN; END IF;
  PERFORM public.realtime_fold_committed(organization_id);
END $$;
