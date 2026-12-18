-- Run admission (0180): block_document ranked like flag_for_review, so a run asking for flag_for_review was admitted
-- into a Block-document project. Ranks now match PII_ACTION_RANK (packages/shared/src/policy-admission.ts), and every
-- value is type-checked so the function is never looser than pipelinePolicyCovers there; a test compares both.
-- Missing or JSON null values take the schema defaults, except `patterns` and `allowlistPatterns`: there only a
-- missing key takes the default, and JSON null is not a list, so it fails closed. A value of an unknown kind (an unknown or non-string action or
-- privacy mode, a non-boolean run `enabled`, a list that is not an array of strings) is the weakest on the run and
-- above every known value on the project, so nothing is admitted against it. A project pipeline or PII policy that is
-- present but not an object admits nothing. The project's policy is on unless `enabled` is missing, null or false.
CREATE OR REPLACE FUNCTION docslurp_pipeline_policy_covers(candidate jsonb, required jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  defaults constant jsonb := '["ssn","credit-card","openai-api-key","anthropic-api-key","github-token","generic-api-key","aws-access-key","stripe-api-key","private-key"]';
  run_pii jsonb := candidate->'piiPolicy';
  project_pii jsonb := required->'piiPolicy';
  run_mode jsonb := candidate->'privacyMode';
  project_mode jsonb := required->'privacyMode';
  run_action jsonb := run_pii->'action';
  project_action jsonb := project_pii->'action';
  run_patterns jsonb := coalesce(run_pii->'patterns', defaults);
  project_patterns jsonb := coalesce(project_pii->'patterns', defaults);
  run_allow jsonb := coalesce(run_pii->'allowlistPatterns', '[]');
  project_allow jsonb := coalesce(project_pii->'allowlistPatterns', '[]');
  list jsonb;
BEGIN
  IF (required IS NOT NULL AND required <> 'null' AND jsonb_typeof(required) <> 'object')
     OR (project_pii IS NOT NULL AND project_pii <> 'null' AND jsonb_typeof(project_pii) <> 'object') THEN
    RETURN false;
  END IF;
  IF (CASE WHEN run_mode IS NULL OR run_mode = 'null' THEN 0 WHEN jsonb_typeof(run_mode) <> 'string' THEN -1
        ELSE CASE run_mode #>> '{}' WHEN 'strict-privacy' THEN 2 WHEN 'local-only' THEN 1 WHEN 'standard' THEN 0 ELSE -1 END END)
     < (CASE WHEN project_mode IS NULL OR project_mode = 'null' THEN 0 WHEN jsonb_typeof(project_mode) <> 'string' THEN 3
        ELSE CASE project_mode #>> '{}' WHEN 'strict-privacy' THEN 2 WHEN 'local-only' THEN 1 WHEN 'standard' THEN 0 ELSE 3 END END) THEN
    RETURN false;
  END IF;
  IF project_pii->'enabled' IS NULL OR project_pii->'enabled' IN ('null', 'false') THEN
    RETURN true;
  END IF;
  IF run_pii->'enabled' IS DISTINCT FROM 'true'::jsonb THEN
    RETURN false;
  END IF;
  IF (CASE WHEN run_action IS NULL OR run_action = 'null' THEN 1 WHEN jsonb_typeof(run_action) <> 'string' THEN -1
        ELSE CASE run_action #>> '{}' WHEN 'block_document' THEN 4 WHEN 'block_indexing' THEN 3 WHEN 'redact_artifacts' THEN 2 WHEN 'flag_for_review' THEN 1 ELSE -1 END END)
     < (CASE WHEN project_action IS NULL OR project_action = 'null' THEN 1 WHEN jsonb_typeof(project_action) <> 'string' THEN 5
        ELSE CASE project_action #>> '{}' WHEN 'block_document' THEN 4 WHEN 'block_indexing' THEN 3 WHEN 'redact_artifacts' THEN 2 WHEN 'flag_for_review' THEN 1 ELSE 5 END END) THEN
    RETURN false;
  END IF;
  FOREACH list IN ARRAY ARRAY[run_patterns, project_patterns, run_allow, project_allow] LOOP
    IF jsonb_typeof(list) <> 'array' OR EXISTS (SELECT 1 FROM jsonb_array_elements(list) item WHERE jsonb_typeof(item) <> 'string') THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN run_patterns @> project_patterns AND project_allow @> run_allow;
END
$$;
