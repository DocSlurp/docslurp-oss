-- performance_log is an append-only log: its rows arrive by the thousand, and retention deletes them by the million.
-- The realtime row trigger looked up the run and touched the revision counters for each one. Live views follow run
-- events, stage states and the run itself, whose own triggers still advance the same scopes. The trigger is disabled,
-- not dropped: a disabled trigger costs a write nothing, and ENABLE TRIGGER brings it back.
-- ALTER TABLE takes a lock that blocks writes: give up instead of queueing every insert behind it, then try again.
DO $$
DECLARE attempt integer := 0;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  WHILE EXISTS (SELECT 1 FROM pg_trigger
                WHERE tgrelid = 'public.performance_log'::regclass AND tgname = 'realtime_changed' AND tgenabled <> 'D') LOOP
    BEGIN
      ALTER TABLE public.performance_log DISABLE TRIGGER realtime_changed;
    EXCEPTION WHEN lock_not_available THEN
      attempt := attempt + 1;
      IF attempt >= 30 THEN RAISE; END IF;
      PERFORM pg_sleep(1);
    END;
  END LOOP;
END $$;
