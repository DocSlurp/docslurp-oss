SET LOCAL lock_timeout = '5s';

-- Preserve existing references. Validate in a later migration once legacy slugs have been reviewed.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'organizations'::regclass AND conname = 'organizations_slug_not_id_check'
  ) THEN
    ALTER TABLE organizations ADD CONSTRAINT organizations_slug_not_id_check
      CHECK (slug !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') NOT VALID;
  END IF;
END
$$;
