-- Run admission (0180): block_document ranked like flag_for_review, so a run asking for flag_for_review was admitted
-- into a Block-document project. Ranks now match PII_ACTION_RANK (packages/shared/src/policy-admission.ts); a test
-- compares every pair. An unknown action or privacy mode is the weakest on the run and the strictest on the project.
CREATE OR REPLACE FUNCTION docslurp_pipeline_policy_covers(candidate jsonb, required jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT
    CASE coalesce(candidate->>'privacyMode', 'standard') WHEN 'strict-privacy' THEN 2 WHEN 'local-only' THEN 1 WHEN 'standard' THEN 0 ELSE -1 END >=
    CASE coalesce(required->>'privacyMode', 'standard') WHEN 'strict-privacy' THEN 2 WHEN 'local-only' THEN 1 WHEN 'standard' THEN 0 ELSE 2 END
    AND (
      NOT coalesce((required->'piiPolicy'->>'enabled')::boolean, false)
      OR (
        coalesce((candidate->'piiPolicy'->>'enabled')::boolean, false)
        AND CASE coalesce(candidate->'piiPolicy'->>'action', 'flag_for_review') WHEN 'block_document' THEN 4 WHEN 'block_indexing' THEN 3 WHEN 'redact_artifacts' THEN 2 WHEN 'flag_for_review' THEN 1 ELSE 0 END >=
            CASE coalesce(required->'piiPolicy'->>'action', 'flag_for_review') WHEN 'block_document' THEN 4 WHEN 'block_indexing' THEN 3 WHEN 'redact_artifacts' THEN 2 WHEN 'flag_for_review' THEN 1 ELSE 4 END
        AND coalesce(candidate->'piiPolicy'->'patterns', '["ssn","credit-card","openai-api-key","anthropic-api-key","github-token","generic-api-key","aws-access-key","stripe-api-key","private-key"]'::jsonb)
          @> coalesce(required->'piiPolicy'->'patterns', '["ssn","credit-card","openai-api-key","anthropic-api-key","github-token","generic-api-key","aws-access-key","stripe-api-key","private-key"]'::jsonb)
        AND coalesce(required->'piiPolicy'->'allowlistPatterns', '[]'::jsonb) @> coalesce(candidate->'piiPolicy'->'allowlistPatterns', '[]'::jsonb)
      )
    )
$$;
