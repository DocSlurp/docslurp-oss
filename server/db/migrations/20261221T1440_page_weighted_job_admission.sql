-- Optional page limits for fair job admission (0186). A fleet that reads pages in shared batches holds as many pages as
-- its batches need, however they are split into jobs: a job cap alone counts a one-page image and a 64-page batch alike.
-- NULL (the default) keeps the fleet on its job caps only, exactly as before.
ALTER TABLE public.compute_job_fleets ADD COLUMN IF NOT EXISTS max_pages integer
  CHECK (max_pages IS NULL OR max_pages BETWEEN 1 AND 1000000);
--> statement-breakpoint
ALTER TABLE public.compute_job_fleets ADD COLUMN IF NOT EXISTS max_pages_per_org integer
  CHECK (max_pages_per_org IS NULL OR max_pages_per_org BETWEEN 1 AND 1000000);
--> statement-breakpoint
-- An organization limit above the fleet's could never bind.
ALTER TABLE public.compute_job_fleets DROP CONSTRAINT IF EXISTS compute_job_fleets_org_pages_within_fleet;
--> statement-breakpoint
ALTER TABLE public.compute_job_fleets ADD CONSTRAINT compute_job_fleets_org_pages_within_fleet
  CHECK (max_pages IS NULL OR max_pages_per_org IS NULL OR max_pages_per_org <= max_pages);
--> statement-breakpoint
-- As 0186, with two additions. A fleet at max_pages admits nothing more, and an organization at max_pages_per_org is
-- passed over. Admission stops once the limit is reached, so the last job may pass it by its own size: a large job is
-- never locked out by small ones. Other organizations keep room only when max_pages is above max_pages_per_org plus the
-- largest job. With max_pages_per_org set, the organization holding the fewest admitted pages goes
-- first (otherwise the fewest jobs), oldest first within it. Both job caps still apply.
CREATE OR REPLACE FUNCTION public.compute_job_admit(p_fleet text, p_ticket uuid, p_lease_seconds integer) RETURNS text
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE cap integer; org_cap integer; page_cap integer; org_page_cap integer; total integer; total_pages bigint; pick uuid; result text;
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds < 5 OR p_lease_seconds > 3600 THEN RAISE EXCEPTION 'Invalid compute job lease'; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('compute-job-fleet:' || p_fleet, 0));
  SELECT max_jobs, max_jobs_per_org, max_pages, max_pages_per_org INTO cap, org_cap, page_cap, org_page_cap
    FROM public.compute_job_fleets WHERE id = p_fleet AND enabled FOR SHARE;
  IF cap IS NULL THEN RETURN 'unavailable'; END IF;
  DELETE FROM public.compute_job_tickets WHERE fleet_id = p_fleet AND expires_at < clock_timestamp();
  UPDATE public.compute_job_tickets
    SET expires_at = clock_timestamp() + p_lease_seconds * interval '1 second',
        state = CASE WHEN state = 'routing' THEN 'waiting' ELSE state END,
        queued_at = coalesce(queued_at, clock_timestamp())
    WHERE id = p_ticket AND fleet_id = p_fleet;
  IF NOT FOUND THEN RETURN 'unknown'; END IF;
  LOOP
    SELECT count(*), coalesce(sum(pages), 0) INTO total, total_pages
      FROM public.compute_job_tickets WHERE fleet_id = p_fleet AND state = 'admitted';
    EXIT WHEN total >= cap OR total_pages >= page_cap;
    pick := NULL;
    SELECT t.id INTO pick FROM public.compute_job_tickets t
      LEFT JOIN (SELECT org_key, count(*) AS n, sum(pages) AS p FROM public.compute_job_tickets
                 WHERE fleet_id = p_fleet AND state = 'admitted' GROUP BY org_key) held ON held.org_key = t.org_key
      WHERE t.fleet_id = p_fleet AND t.state = 'waiting' AND coalesce(held.n, 0) < org_cap
        AND (org_page_cap IS NULL OR coalesce(held.p, 0) < org_page_cap)
      ORDER BY CASE WHEN org_page_cap IS NULL THEN coalesce(held.n, 0) ELSE coalesce(held.p, 0) END, t.queued_at, t.id LIMIT 1;
    EXIT WHEN pick IS NULL;
    UPDATE public.compute_job_tickets SET state = 'admitted', admitted_at = clock_timestamp() WHERE id = pick;
  END LOOP;
  SELECT state INTO result FROM public.compute_job_tickets WHERE id = p_ticket;
  RETURN result;
END $$;
