-- Opt in per fleet. NULL preserves the existing job and page limits. An elastic fleet lends
-- another base share per interval of continuous demand up to 94% of each fleet limit.
ALTER TABLE public.compute_job_fleets ADD COLUMN IF NOT EXISTS borrow_step_seconds integer
  CHECK (borrow_step_seconds BETWEEN 1 AND 3600);
--> statement-breakpoint
-- Carry the start of a busy period across overlapping grants. Short jobs can finish
-- faster than one ramp interval. No row survives once the queue and leases drain.
ALTER TABLE public.compute_job_tickets ADD COLUMN IF NOT EXISTS demand_since timestamptz;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.compute_job_admit(p_fleet text, p_ticket uuid, p_lease_seconds integer) RETURNS text
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  step_seconds integer; as_of timestamptz; started timestamptz; pick_pages integer;
  cap integer; org_cap integer; page_cap integer; org_page_cap integer;
  sole_org text; room integer; shares numeric;
  total integer; total_pages bigint; pick uuid; result text;
  lock_key bigint := pg_catalog.hashtextextended('compute-job-fleet:' || p_fleet, 0);
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds < 5 OR p_lease_seconds > 3600 THEN RAISE EXCEPTION 'Invalid compute job lease'; END IF;
  -- A competing allocator already fills the queue. Renew previously polled
  -- waiters and acknowledge live grants without joining its lock queue.
  -- A first poll (including a non-retrying caller) always gets an allocation pass.
  IF NOT pg_catalog.pg_try_advisory_xact_lock(lock_key) THEN
    UPDATE public.compute_job_tickets t
      SET expires_at = clock_timestamp() + p_lease_seconds * interval '1 second'
      FROM public.compute_job_fleets f
      WHERE t.fleet_id=p_fleet AND t.id=p_ticket AND f.id=t.fleet_id AND f.enabled
        AND f.borrow_step_seconds IS NOT NULL AND t.expires_at >= clock_timestamp()
        AND (t.state='admitted' OR (t.state='waiting' AND t.demand_since IS NOT NULL
          AND (f.max_pages IS NULL OR t.pages <= greatest(1, f.max_pages * 94 / 100))))
      RETURNING t.state INTO result;
    IF FOUND THEN RETURN result; END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock(lock_key);
  END IF;
  SELECT max_jobs, max_jobs_per_org, max_pages, max_pages_per_org, borrow_step_seconds
    INTO cap, org_cap, page_cap, org_page_cap, step_seconds
    FROM public.compute_job_fleets WHERE id = p_fleet AND enabled FOR SHARE;
  IF cap IS NULL THEN RETURN 'unavailable'; END IF;
  IF step_seconds IS NOT NULL THEN
    cap := greatest(1, cap * 94 / 100);
    page_cap := CASE WHEN page_cap IS NOT NULL THEN greatest(1, page_cap * 94 / 100) END;
  END IF;
  DELETE FROM public.compute_job_tickets WHERE fleet_id = p_fleet AND expires_at < clock_timestamp();
  UPDATE public.compute_job_tickets
    SET expires_at = clock_timestamp() + p_lease_seconds * interval '1 second',
        demand_since = CASE WHEN step_seconds IS NOT NULL THEN coalesce(demand_since, queued_at, clock_timestamp()) END,
        state = CASE WHEN state = 'routing' THEN 'waiting' ELSE state END,
        queued_at = coalesce(queued_at, clock_timestamp())
    WHERE id = p_ticket AND fleet_id = p_fleet;
  IF NOT FOUND THEN RETURN 'unknown'; END IF;
  as_of := clock_timestamp();
  -- Never leave an unserviceable head blocking smaller jobs. An already admitted
  -- lease survives a downshift until its owner finishes or the lease expires.
  IF step_seconds IS NOT NULL AND EXISTS (SELECT FROM public.compute_job_tickets
    WHERE fleet_id = p_fleet AND id = p_ticket AND state = 'waiting' AND pages > page_cap)
  THEN RETURN 'unavailable'; END IF;
  -- A homogeneous burst has only one fair ordering. Grant its FIFO prefix
  -- in one update instead of rescanning a long queue once per free slot.
  IF step_seconds IS NOT NULL THEN
    SELECT min(org_key), min(coalesce(demand_since, queued_at)), count(*) FILTER (WHERE state='admitted')
      INTO sole_org, started, total FROM public.compute_job_tickets
      WHERE fleet_id=p_fleet AND state IN ('waiting','admitted')
      HAVING min(org_key)=max(org_key) AND max(pages)=1;
    IF sole_org IS NOT NULL THEN
      shares := 1 + floor(greatest(0, extract(epoch FROM as_of - started)) / step_seconds);
      room := least(cap, page_cap, org_cap * shares, org_page_cap * shares) - total;
      IF room > 0 THEN
        UPDATE public.compute_job_tickets SET state='admitted', admitted_at=clock_timestamp(), demand_since=started
          WHERE fleet_id=p_fleet AND state='waiting' AND id IN (
            SELECT id FROM public.compute_job_tickets WHERE fleet_id=p_fleet
              AND org_key=sole_org AND state='waiting' AND pages=1 AND queued_at <= as_of
            ORDER BY queued_at, id LIMIT room);
      END IF;
      SELECT state INTO result FROM public.compute_job_tickets WHERE id=p_ticket AND fleet_id=p_fleet;
      RETURN result;
    END IF;
  END IF;
  LOOP
    SELECT count(*), coalesce(sum(pages), 0) INTO total, total_pages
      FROM public.compute_job_tickets WHERE fleet_id = p_fleet AND state = 'admitted';
    EXIT WHEN total >= cap OR total_pages >= page_cap;
    pick := NULL;
    SELECT t.id, t.pages, least(t.queued_at, held.oldest) INTO pick, pick_pages, started FROM public.compute_job_tickets t
      LEFT JOIN (SELECT org_key, count(*) AS n, sum(pages) AS p, min(coalesce(demand_since, queued_at)) AS oldest FROM public.compute_job_tickets
                 WHERE fleet_id = p_fleet AND state = 'admitted' GROUP BY org_key) held ON held.org_key = t.org_key
      -- Only live demand contributes to the ramp. An empty organization starts over.
      CROSS JOIN LATERAL (SELECT 1 + coalesce(floor(greatest(0, extract(epoch FROM
        as_of - least(t.queued_at, held.oldest))) / step_seconds), 0) AS shares) ramp
      WHERE t.fleet_id = p_fleet AND t.state = 'waiting'
        AND (step_seconds IS NULL OR page_cap IS NULL OR t.pages <= page_cap)
        AND coalesce(held.n, 0) < org_cap * ramp.shares
        AND (org_page_cap IS NULL OR CASE WHEN step_seconds IS NULL THEN coalesce(held.p, 0) < org_page_cap
          ELSE coalesce(held.p, 0) + t.pages <= org_page_cap * ramp.shares END)
      ORDER BY (coalesce(held.n, 0) >= org_cap OR
                (org_page_cap IS NOT NULL AND coalesce(held.p, 0) >= org_page_cap)),
        CASE WHEN org_page_cap IS NULL THEN coalesce(held.n, 0) ELSE coalesce(held.p, 0) END,
        t.queued_at, t.id LIMIT 1;
    -- Drain enough room for the fair winner. Skipping it on every poll starves large batches.
    EXIT WHEN pick IS NULL OR (step_seconds IS NOT NULL AND total_pages + pick_pages > page_cap);
    UPDATE public.compute_job_tickets SET state = 'admitted', admitted_at = clock_timestamp(),
      demand_since = CASE WHEN step_seconds IS NOT NULL THEN started END
      WHERE id = pick AND fleet_id = p_fleet AND state = 'waiting';
  END LOOP;
  SELECT state INTO result FROM public.compute_job_tickets WHERE id = p_ticket;
  RETURN result;
END $$;
