-- Add nullable brief provenance and privacy floor columns to chat_turns without scanning existing rows.
ALTER TABLE public.chat_turns
  ADD COLUMN IF NOT EXISTS turn_origin text CHECK (turn_origin IN ('user', 'brief_suggestion')),
  ADD COLUMN IF NOT EXISTS origin_run_id text,
  ADD COLUMN IF NOT EXISTS origin_execution_generation text,
  ADD COLUMN IF NOT EXISTS origin_delivery_revision bigint,
  ADD COLUMN IF NOT EXISTS origin_question_id text,
  ADD COLUMN IF NOT EXISTS origin_scope_json jsonb,
  ADD COLUMN IF NOT EXISTS privacy_floor text;
