-- Add nullable brief provenance and privacy floor columns to chat_turns without scanning existing rows.
ALTER TABLE public.chat_turns
  ADD COLUMN IF NOT EXISTS turn_origin text,
  ADD COLUMN IF NOT EXISTS origin_run_id text,
  ADD COLUMN IF NOT EXISTS origin_execution_generation text,
  ADD COLUMN IF NOT EXISTS origin_delivery_revision bigint,
  ADD COLUMN IF NOT EXISTS origin_question_id text,
  ADD COLUMN IF NOT EXISTS origin_scope_json jsonb,
  ADD COLUMN IF NOT EXISTS privacy_floor text;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chat_turns_turn_origin_check'
      AND conrelid = 'public.chat_turns'::regclass
  ) THEN
    -- contract-compatible: 0c47a419e38f93547b79c54938793bd7e2773513 the running release never writes turn_origin (nullable column added above, NULL satisfies CHECK)
    -- contract: adds a NOT VALID CHECK on the newly added nullable turn_origin column without scanning existing rows; validated separately in 20261230T0847
    ALTER TABLE public.chat_turns
      ADD CONSTRAINT chat_turns_turn_origin_check
      CHECK (turn_origin IN ('user', 'brief_suggestion')) NOT VALID;
  END IF;
END;
$$;
