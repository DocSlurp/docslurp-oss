-- Install the check before the backfill so old writers cannot race validation.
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

-- A reserved slug falls back to the organization's own ID.
UPDATE organizations AS org
SET slug = NULL
WHERE org.slug ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
   OR EXISTS (SELECT 1 FROM organizations AS other WHERE other.id = org.slug AND other.id <> org.id);

ALTER TABLE organizations VALIDATE CONSTRAINT organizations_slug_not_id_check;

-- Newly provisioned organizations receive UUIDs. Legacy text IDs also reserve
-- their exact value in the slug namespace, except on their own row.
CREATE OR REPLACE FUNCTION docslurp_check_organization_reference() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id = OLD.id AND NEW.slug IS NOT DISTINCT FROM OLD.slug THEN
      RETURN NULL;
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM public.organizations WHERE id = NEW.slug AND id <> NEW.id)
    OR EXISTS (SELECT 1 FROM public.organizations WHERE slug = NEW.id AND id <> NEW.id)
  THEN
    RAISE unique_violation USING
      MESSAGE = 'Organization slug conflicts with an organization ID',
      CONSTRAINT = 'organizations_id_slug_distinct';
  END IF;
  RETURN NULL;
END
$$;

CREATE OR REPLACE TRIGGER organizations_id_slug_distinct
AFTER INSERT OR UPDATE OF id, slug ON organizations
FOR EACH ROW EXECUTE FUNCTION docslurp_check_organization_reference();
