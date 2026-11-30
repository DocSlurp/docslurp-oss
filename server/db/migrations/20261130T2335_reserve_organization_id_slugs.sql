-- Organizations whose existing slug looks like an ID fall back to their own ID.
UPDATE organizations
SET slug = NULL
WHERE slug ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'organizations'::regclass AND conname = 'organizations_slug_not_id_check'
  ) THEN
    ALTER TABLE organizations ADD CONSTRAINT organizations_slug_not_id_check
      CHECK (slug !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
  END IF;
END
$$;
