SET LOCAL lock_timeout = '5s';

-- Preserve existing references and keep rows with legacy slugs writable.
DO $$
DECLARE
  reserved_slug_pattern CONSTANT text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  reserved_slugs bigint;
BEGIN
  LOCK TABLE organizations IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'organizations'::regclass AND conname = 'organizations_slug_not_id_check'
  ) THEN
    RETURN;
  END IF;
  SELECT count(*) INTO reserved_slugs FROM organizations WHERE slug ~* reserved_slug_pattern;
  IF reserved_slugs > 0 THEN
    RAISE NOTICE 'Skipping the organization slug check because % existing slugs use the reserved shape', reserved_slugs;
    RETURN;
  END IF;
  EXECUTE format(
    'ALTER TABLE organizations ADD CONSTRAINT organizations_slug_not_id_check CHECK (slug !~* %L) NOT VALID',
    reserved_slug_pattern
  );
  ALTER TABLE organizations VALIDATE CONSTRAINT organizations_slug_not_id_check;
END
$$;
