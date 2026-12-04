import { openAiResidency, type OpenAiResidency } from "@docslurp/shared";

/**
 * Verifies, once per process at startup, that the platform OpenAI key belongs to a project with the attested data
 * residency. OpenAI's regional endpoint serves a key from a project without data residency too, so the endpoint alone
 * proves nothing (docs/evals/openai-residency-key-probe-2026-12-04.json). A residency project's key, though, is refused on
 * the global endpoint: `GET https://api.openai.com/v1/models` (no tokens billed) answers 401 `incorrect_hostname`
 * naming the project's regional host. That answer, naming the attested host, is the only one that admits the direct
 * GPT-6 Luna member; anything else (200, another error or host, a network failure, a timeout) leaves Luna on OpenRouter
 * and is logged as an error. It never stops the worker: a network blip must not stop ingestion. A malformed attestation
 * or an empty key still does (openAiResidency, initializeCapabilityPools).
 */

/** Fixed: no tenant or request input reaches this URL. */
export const OPENAI_GEOGRAPHY_PROBE_URL = "https://api.openai.com/v1/models";
const PROBE_TIMEOUT_MS = 5_000;
const MAX_PROBE_BODY_CHARS = 16_384;

export interface OpenAiResidencyProbeOutcome {
  readonly admitted: boolean;
  readonly status: number | null;
  readonly code: string | null;
  /** Fixed text for the log: why the key was or was not admitted. */
  readonly reason: string;
}

type Env = Record<string, string | undefined>;
type ProbeDeps = { fetchImpl?: typeof fetch; timeoutMs?: number };

let probed: Promise<OpenAiResidency | null> | null = null;
let verified: OpenAiResidency | null = null;

/** Whether `message` names `host` as a whole hostname. */
function namesHost(message: string, host: string): boolean {
  const escaped = host.replace(/\./g, "\\.");
  return new RegExp(`(^|[^a-z0-9.-])${escaped}([^a-z0-9-]|$)`, "i").test(message);
}

/** One probe of the key's project geography against the global endpoint. Never throws. */
export async function probeOpenAiProjectGeography(residency: OpenAiResidency, apiKey: string, deps: ProbeDeps = {}): Promise<OpenAiResidencyProbeOutcome> {
  const host = new URL(residency.baseUrl).hostname;
  let response: Response;
  try {
    response = await (deps.fetchImpl ?? fetch)(OPENAI_GEOGRAPHY_PROBE_URL, {
      method: "GET",
      headers: { authorization: `Bearer ${apiKey}` },
      redirect: "error",
      signal: AbortSignal.timeout(deps.timeoutMs ?? PROBE_TIMEOUT_MS),
    });
  } catch (error) {
    const name = error && typeof error === "object" ? String((error as { name?: unknown }).name ?? "") : "";
    return { admitted: false, status: null, code: null, reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : "network error" };
  }
  let code: string | null = null;
  let message = "";
  try {
    const text = await response.text();
    if (text.length <= MAX_PROBE_BODY_CHARS) {
      const error = (JSON.parse(text) as { error?: { code?: unknown; message?: unknown } } | null)?.error;
      code = typeof error?.code === "string" ? error.code : null;
      message = typeof error?.message === "string" ? error.message : "";
    }
  } catch {
    // Not a JSON error body: not the answer that admits.
  }
  if (response.status !== 401) return { admitted: false, status: response.status, code, reason: "the global endpoint did not refuse the key (a project without data residency)" };
  if (code !== "incorrect_hostname") return { admitted: false, status: 401, code, reason: "refused for another reason than the project's region" };
  if (!namesHost(message, host)) return { admitted: false, status: 401, code, reason: `the project's region is not ${residency.region}` };
  return { admitted: true, status: 401, code, reason: `the key's project serves only ${host}` };
}

/**
 * The attested residency once the key's project geography is verified, else null; throws (the worker refuses to start)
 * only for a malformed attestation or an empty key. Probes once per process; later calls return the first answer.
 */
export function verifyOpenAiResidency(env: Env = process.env, deps: ProbeDeps = {}): Promise<OpenAiResidency | null> {
  const residency = openAiResidency(env);
  if (!residency) return Promise.resolve(null);
  const apiKey = env.OPENAI_API_KEY?.trim() ?? "";
  if (!apiKey) throw new Error("OPENAI_DATA_RESIDENCY is set but OPENAI_API_KEY is empty");
  probed ??= probeOpenAiProjectGeography(residency, apiKey, deps).then((outcome) => {
    const line = `status=${outcome.status ?? "none"} code=${outcome.code ?? "none"} region=${residency.region}`;
    if (outcome.admitted) {
      console.log(`[openai-residency] key's project geography verified (${line}); GPT-6 Luna reads on ${residency.baseUrl}`);
      verified = residency;
      return residency;
    }
    console.error(`[openai-residency] key's project geography NOT verified (${line}): ${outcome.reason}; GPT-6 Luna stays on OpenRouter`);
    verified = null;
    return null;
  });
  return probed;
}

/** The residency this process verified at startup (verifyOpenAiResidency), or null. */
export function verifiedOpenAiResidency(): OpenAiResidency | null {
  return verified;
}

export function resetOpenAiResidencyProbeForTests(): void {
  probed = null;
  verified = null;
}
