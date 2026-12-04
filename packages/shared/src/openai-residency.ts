/**
 * OpenAI data residency for page reads on OpenAI's own API. OpenAI processes a project without data residency globally,
 * so a page read is sent to OpenAI directly only when the operator attests the project's region
 * (`OPENAI_DATA_RESIDENCY=us` or `eu`) and the configured base URL (`OPENAI_BASE_URL`) is that region's endpoint:
 * `https://us.api.openai.com/v1` or `https://eu.api.openai.com/v1` (OpenAI data residency guide). The attestation is
 * the operator's statement that the key belongs to a project created with that region. OpenAI's regional endpoint
 * serves a key from a project without data residency too (docs/evals/openai-residency-key-probe-2026-12-04.json), so
 * the worker also probes the key's project geography once at startup (worker lib/openai-residency-probe.ts: a 401
 * `incorrect_hostname` naming the regional host on the global endpoint) and activates the residency only when that
 * answer comes back. Here, only the variable and the URL are checked; a mismatch between those two is a startup
 * failure, never a silent global request.
 *
 * Unset: no attestation, and OpenAI's own API carries no customer page (the vision pool keeps GPT-6 Luna on its
 * region-tagged OpenRouter hosts).
 */

export type OpenAiResidencyRegion = "US" | "EU";

export interface OpenAiResidency {
  readonly region: OpenAiResidencyRegion;
  /** The regional endpoint, normalised (`https://us.api.openai.com/v1`). */
  readonly baseUrl: string;
  /** What states the region, for pool member evidence. */
  readonly source: string;
}

type Env = Record<string, string | undefined>;

const REGIONS: Readonly<Record<string, OpenAiResidencyRegion>> = { us: "US", eu: "EU" };

/** OpenAI's regional API endpoint for `region`. */
export function openAiResidencyBaseUrl(region: OpenAiResidencyRegion): string {
  return `https://${region.toLowerCase()}.api.openai.com/v1`;
}

/**
 * The attested OpenAI data residency, or null when `OPENAI_DATA_RESIDENCY` is unset. Throws when it is set but is not
 * `us` or `eu`, or when `OPENAI_BASE_URL` (trimmed, trailing slashes ignored) is not exactly that region's endpoint: the
 * worker refuses to start rather than send pages to an endpoint the attestation does not cover.
 */
export function openAiResidency(env: Env): OpenAiResidency | null {
  const raw = env.OPENAI_DATA_RESIDENCY?.trim().toLowerCase();
  if (!raw) return null;
  const region = REGIONS[raw];
  if (!region) throw new Error("OPENAI_DATA_RESIDENCY must be us or eu");
  const expected = openAiResidencyBaseUrl(region);
  // Exactly the regional endpoint (a trailing slash aside): the same comparison the worker makes before each send
  // (isAttestedOpenAiBaseUrl), so no URL form passes at startup that the send-time check would then skip.
  const configured = env.OPENAI_BASE_URL?.trim().replace(/\/+$/, "") ?? "";
  if (configured !== expected) throw new Error(`OPENAI_DATA_RESIDENCY=${raw} needs OPENAI_BASE_URL=${expected}`);
  return Object.freeze({ region, baseUrl: expected, source: `OPENAI_DATA_RESIDENCY=${raw} with OPENAI_BASE_URL=${expected}` });
}

let active: OpenAiResidency | null = null;

/** The worker's attested residency (set once at startup), or null: no OpenAI page reads anywhere else. */
export function activeOpenAiResidency(): OpenAiResidency | null {
  return active;
}

/** Set by the worker at startup from its environment (openAiResidency). */
export function setActiveOpenAiResidency(residency: OpenAiResidency | null): void {
  active = residency;
}

/** Whether `baseUrl` is the attested residency endpoint (trailing slash ignored). */
export function isAttestedOpenAiBaseUrl(baseUrl: string | null | undefined, residency: OpenAiResidency | null = active): boolean {
  if (!residency || !baseUrl) return false;
  return baseUrl.trim().replace(/\/+$/, "") === residency.baseUrl;
}
