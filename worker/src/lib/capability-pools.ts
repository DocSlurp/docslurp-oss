/**
 * Worker side of the capability pools (@docslurp/shared capability-pools.ts): resolve them once at startup from core's
 * members, the built-in local services this deployment runs, and the members plugins register; refuse to start when any
 * member could send a customer page outside the US and EU; log them; and record which member served a page and every
 * failover, per capability, on the pipeline meter (docs/pipeline-metrics.md).
 */
import {
  activeCapabilityPools, assertCapabilityPoolRegions, isAttestedOpenAiBaseUrl, isDirectOpenAiLunaModel, OPENAI_DIRECT_LUNA_MODEL, openAiResidency, setActiveOpenAiResidency, capabilityPoolsLogLine, defaultVisionConfig, isAutomaticSelectionDenied, localPdfModeRequested,
  attestedRegion, buildDecisionModelCatalog, findJinaNanoUri, poolHostRegion, switchDisabled, isLocalModelProvider, localServiceMember, lookupPrivateModelRoute, parseLlmModelUri, poolMemberForModel, resolveCapabilityPools, setActiveCapabilityPools, visionRouteRegionProblem,
  visionModelCatalog, visionModelUriProblem, visionProfileCatalog,
  type CapabilityPools, type LlmPoolMember, type PoolCapability, type PoolFailoverReason, type ServicePoolMember,
} from "@docslurp/shared";
import { recordPipelineTelemetry } from "@docslurp/shared/observability";

import { autoScanPageImageReaderProvider, mathPageImageReaderProvider, pageImageReaderProvider, poolServiceMembers, sandboxedOcrProvider, sandboxedPdfProviders, visionPageImageReaderProvider } from "../extractors/plugins.js";
import { setTextPoolTelemetry } from "../extractors/text-pool.js";
import { VISION_MODEL_PROFILES, visionModelProfile } from "../tools/vision-model-profiles.js";
import { decisionModelRegionProblem } from "../routing/decision-client.js";
import { verifiedOpenAiResidency } from "./openai-residency-probe.js";

type Env = NodeJS.ProcessEnv;

/** Every plugin service that serves pages, by capability: each must be a registered pool member. */
function pluginServices(): Array<{ capability: PoolCapability; backend: string }> {
  return [
    ...sandboxedPdfProviders().map((provider) => ({ capability: "text" as const, backend: provider.id })),
    ...(sandboxedOcrProvider() ? [{ capability: "ocr" as const, backend: sandboxedOcrProvider()!.id }] : []),
    ...[...new Set([pageImageReaderProvider(), visionPageImageReaderProvider(), autoScanPageImageReaderProvider(), mathPageImageReaderProvider()])]
      .flatMap((reader) => reader ? [{ capability: "ocr" as const, backend: reader.id }] : []),
  ];
}

/** Built-in services that run inside this deployment (customer-owned local execution only). */
function localMembers(env: Env): ServicePoolMember[] {
  const members: ServicePoolMember[] = [];
  if (localPdfModeRequested(env)) members.push(localServiceMember("text", "local-pdf", "local-pdf"));
  if (env.DOCSLURP_OCR_MODE?.trim().toLowerCase() === "local") members.push(localServiceMember("ocr", "local-ocr", "local-ocr"));
  return members;
}

/**
 * Resolve, check and activate this worker's pools; throws (the worker refuses to start) when:
 * - a member's hosts or service region is not US, EU (or global, for a plugin service) (or this deployment, for built-ins);
 * - a plugin serves pages without registering its pool member (its region would be unknown);
 * - DOCSLURP_OCR_ESCALATION_MODEL or DOCSLURP_VISION_FALLBACK_MODEL names a model that is no pool member.
 */
export function initializeCapabilityPools(env: Env = process.env, log: (line: string) => void = console.log): CapabilityPools {
  // OpenAI data residency first (throws on an attestation its OPENAI_BASE_URL does not match, or with no key): it decides
  // whether GPT-6 Luna reads on OpenAI's regional API, and whether that catalog route is admitted at all. The direct
  // route is used only when this process verified the key's project geography at startup (verifyOpenAiResidency, awaited
  // by the worker host and preflight before this); otherwise Luna stays on OpenRouter.
  let attested: ReturnType<typeof openAiResidency>;
  try {
    attested = openAiResidency(env);
  } catch (error) {
    throw new Error(`capability pools: ${error instanceof Error ? error.message : String(error)}; refusing to start`);
  }
  // The direct route is useless without a key, and a missing one would only surface as failed page reads.
  if (attested && !env.OPENAI_API_KEY?.trim()) {
    throw new Error("capability pools: OPENAI_DATA_RESIDENCY is set but OPENAI_API_KEY is empty; refusing to start");
  }
  const verified = verifiedOpenAiResidency();
  const residency = attested && verified && verified.baseUrl === attested.baseUrl ? attested : null;
  if (attested && !residency) {
    console.error("[openai-residency] OPENAI_DATA_RESIDENCY is set but the key's project geography was not verified at startup; GPT-6 Luna stays on OpenRouter");
  }
  setActiveOpenAiResidency(residency);
  const services = [...localMembers(env), ...poolServiceMembers()];
  const pools = resolveCapabilityPools({ services, env });
  const problems: string[] = [];
  if (residency) {
    const problem = visionPageRouteRegionProblem(OPENAI_DIRECT_LUNA_MODEL, env.OPENAI_BASE_URL);
    if (problem) problems.push(`OpenAI data residency: ${problem}`);
  }
  // One registration per service: a backend id serves at most one member of a capability.
  const seen = new Set<string>();
  for (const member of services) {
    const key = `${member.capability}:${member.backend}`;
    if (seen.has(key)) problems.push(`the ${member.capability} backend ${member.backend} is registered by more than one pool member`);
    seen.add(key);
  }
  // Every vision profile's host allowlist (a project may choose any of these models) must be stated US or EU hosts.
  for (const model of Object.keys(VISION_MODEL_PROFILES)) {
    // A profile of a model read only on a direct provider's own API (Qwen4 on DeepInfra) is checked as that route.
    const direct = visionModelCatalog.find((entry) => entry.id === model && entry.target === "hosted" && !entry.uri.startsWith("llm://openrouter/"));
    const problem = direct ? visionPageRouteRegionProblem(direct.uri) : visionRouteRegionProblem(model, profileHosts(model));
    if (problem) problems.push(`vision profile: ${problem}`);
  }
  // Every catalog model a project can select (not refused) and every preset must reach only stated US or EU hosts (or
  // run inside this deployment); a refused model is rejected by config validation and never offered.
  for (const entry of visionModelCatalog) {
    if ("refusedReason" in entry || entry.target !== "hosted") continue;
    const problem = visionPageRouteRegionProblem(entry.uri);
    if (problem) problems.push(`vision catalog: ${problem}`);
  }
  // The page router's hosted decision models (when the router is on) must reach only stated US or EU upstreams.
  const routerMode = env.PAGE_ROUTER_MODE?.trim().toLowerCase();
  if ((routerMode === "shadow" || routerMode === "active") && !switchDisabled(env, "router")) {
    const present = Object.fromEntries(Object.keys(env).filter((key) => env[key]?.trim()).map((key) => [key, true]));
    for (const model of buildDecisionModelCatalog({ env: present }).models) {
      const problem = decisionModelRegionProblem(model);
      if (problem) problems.push(`page router (PAGE_ROUTER_MODE=${routerMode}): ${problem}`);
    }
  }
  // Media frame descriptions go to the configured media vision provider: it must state a US or EU region too.
  if (env.MEDIA_REMOTE_ENABLED === "true" && !poolHostRegion(env.MEDIA_VISION_PROVIDER?.trim() || "deepinfra")) {
    problems.push(`media vision provider ${env.MEDIA_VISION_PROVIDER} states no US or EU hosting region`);
  }
  // A private page-image embedder (Jina) must attest a US or EU region.
  const jina = findJinaNanoUri();
  if (jina) {
    const problem = privateRouteRegionProblem(jina, "embedding");
    if (problem) problems.push(`page-image embedder: ${problem}`);
  }
  problems.push(...priceCeilingHostProblems(pools));
  for (const [key, preset] of Object.entries(visionProfileCatalog)) {
    const uri = preset.config.modelUri;
    const problem = visionModelUriProblem(uri) ?? visionPageRouteRegionProblem(uri);
    if (problem) problems.push(`vision preset ${key}: ${problem}`);
  }
  for (const { capability, backend } of pluginServices()) {
    if (!services.some((member) => member.capability === capability && member.backend === backend)) {
      problems.push(`the ${capability} service ${backend} registers no capability pool member (extractor plugin poolMembers), so where it processes pages is unknown`);
    }
  }
  const escalation = env.DOCSLURP_OCR_ESCALATION_MODEL?.trim();
  if (escalation && !isAutomaticSelectionDenied(escalation) && !poolMemberForModel("ocr", escalation, "second-read", pools)) {
    problems.push(`DOCSLURP_OCR_ESCALATION_MODEL=${escalation} is not an ocr second-read pool member`);
  }
  const fallback = env.DOCSLURP_VISION_FALLBACK_MODEL?.trim();
  if (fallback && fallback !== "off" && !poolMemberForModel("vision", fallback, "read", pools)) {
    problems.push(`DOCSLURP_VISION_FALLBACK_MODEL=${fallback} is not a vision pool member`);
  }
  if (problems.length) throw new Error(`capability pools: ${problems.join("; ")}; refusing to start`);
  assertCapabilityPoolRegions(pools);
  setActiveCapabilityPools(pools);
  setTextPoolTelemetry({ served: (id, pages) => recordPoolServed("text", id, pages), failover: (from, to, reason) => recordPoolFailover("text", from, to, reason) });
  log(capabilityPoolsLogLine(pools));
  return pools;
}

/**
 * The vision fallback ladder of a page read on `model`, in the order it is tried (owner, 2026-12-03: a refused or failed
 * read steps down gradually, never straight from the primary model to the text layer):
 *
 * 1. `DOCSLURP_VISION_FALLBACK_MODEL`, when it names a vision pool member;
 * 2. the same model on its pool member's other providers: only for the inherited default, whose profile route and pool
 *    route are different host sets (the pool route is priced at its own ceiling, so a dear host on the profile cannot
 *    refuse the model outright);
 * 3. the vision pool's other automatic members (a secondary model);
 * 4. the OCR pool's automatic second-read members on models not already in the ladder.
 *
 * What the caller keeps when every step fails is the page's text layer or OCR text, reported as a failed read. Empty
 * when the pool fallback is off, or the primary is not a vision pool member (a model the project chose outside it).
 */
export function visionFallbackLadder(model: string, env: Env = process.env, pools: CapabilityPools = activeCapabilityPools(), inheritedDefault = false): LlmPoolMember[] {
  const configured = env.DOCSLURP_VISION_FALLBACK_MODEL?.trim();
  if (configured === "off" || !visionPoolFallbackEnabled(env)) return [];
  const primary = poolMemberForModel("vision", model, "read", pools);
  if (!primary) return [];
  const ladder: LlmPoolMember[] = [];
  const tried = new Set<string>([modelKey(primary.model)]);
  const add = (member: LlmPoolMember | null | undefined, sameModel = false) => {
    if (!member || ladder.some((step) => step.id === member.id)) return;
    if (!sameModel && tried.has(modelKey(member.model))) return;
    tried.add(modelKey(member.model));
    ladder.push(member);
  };
  if (configured) {
    const member = poolMemberForModel("vision", configured, "read", pools);
    if (member && member.id !== primary.id) add(member);
  }
  const inheritedPrimary = inheritedDefault && primary.model === defaultVisionConfig.modelUri;
  if (inheritedPrimary && primary.automaticFailover) add(primary, true);
  const vision = pools.vision.filter((member): member is LlmPoolMember => member.kind === "llm");
  const index = vision.findIndex((member) => member.id === primary.id);
  const others = inheritedPrimary ? [...vision.slice(index + 1), ...vision.slice(0, index)] : vision.slice(index + 1);
  for (const member of others) if (member.stage === "read" && member.automaticFailover) add(member);
  for (const member of pools.ocr) {
    if (member.kind === "llm" && member.stage === "second-read" && member.automaticFailover) add(member);
  }
  return ladder;
}

/** A model URI compared across pools: `llm://openrouter/x/y` and `x/y` are the same model. */
function modelKey(model: string): string {
  // GPT-6 Luna on OpenAI's own API is the same model as on OpenRouter: a ladder never reads a page with it twice.
  return model.trim().replace(/^llm:\/\/(openrouter|openai)\//i, (_, provider: string) => (provider.toLowerCase() === "openai" ? "openai/" : "")).toLowerCase();
}

/** The first step of the vision fallback ladder (cost forecasts price it), or null. */
export function defaultVisionFallbackModel(model: string, env: Env = process.env, pools: CapabilityPools = activeCapabilityPools(), inheritedDefault = false): string | null {
  return visionFallbackLadder(model, env, pools, inheritedDefault)[0]?.model ?? null;
}

/** Planning tokens of one page read (a page image plus the prompt in, a page of Markdown out), for a cost estimate. */
const ESTIMATE_PAGE_TOKENS = { input: 3_000, output: 560 } as const;

/**
 * Estimated cents per page of a vision fallback on `model`: a pool member sent under its own price ceiling is estimated
 * at that ceiling (what it can be billed at most), anything else at its catalog estimate. Null when neither is known.
 */
export function visionFallbackCentsPerPage(model: string, catalogCents: number | null, pools: CapabilityPools = activeCapabilityPools()): number | null {
  const ceiling = poolMemberForModel("vision", model, "read", pools)?.priceCeiling;
  if (!ceiling) return catalogCents;
  return (ESTIMATE_PAGE_TOKENS.input * ceiling.inputUsdPerMTok + ESTIMATE_PAGE_TOKENS.output * ceiling.outputUsdPerMTok) / 1e4;
}

/** The vision member id serving `model` (stamped on results and usage), or null. */
export function visionPoolMemberId(model: string, pools: CapabilityPools = activeCapabilityPools()): string | null {
  return poolMemberForModel("vision", model, "read", pools)?.id ?? null;
}

/** The ocr second-read member id of escalation route `optionId`, or null. */
export function secondReadPoolMemberId(optionId: string, pools: CapabilityPools = activeCapabilityPools()): string | null {
  return pools.ocr.find((member) => member.kind === "llm" && member.escalationRoute?.optionId === optionId)?.id ?? null;
}

/**
 * A member's price ceiling restricts its requests to `ceiling.hosts` (sent as `provider.only`): those hosts must be among
 * the member's own hosts, and each must state a US or EU region itself.
 */
export function priceCeilingHostProblems(pools: CapabilityPools): string[] {
  const problems: string[] = [];
  for (const member of [...pools.ocr, ...pools.vision]) {
    if (member.kind !== "llm" || !member.priceCeiling) continue;
    for (const host of member.priceCeiling.hosts) {
      if (!member.hosts.includes(host)) problems.push(`${member.id}: price ceiling host ${host} is not one of its hosts`);
      if (!poolHostRegion(host)) problems.push(`${member.id}: price ceiling host ${host} has no stated US or EU region`);
    }
  }
  return problems;
}

/** A vision profile's bounded OpenRouter allowlist, or null when it names none (or lets OpenRouter fall back anywhere). */
function profileHosts(model: string): string[] | null {
  const route = visionModelProfile(model)?.openRouterProvider;
  if (!route) return null;
  if ("only" in route) return [...route.only];
  return route.allow_fallbacks ? null : [...route.order];
}

/**
 * Why a page read on `modelUri` (a project's primary or fallback vision model) may not carry a customer page: null when
 * every host it can reach states a US or EU region, or it runs where no third party sees the page (a private operator
 * route, a local runtime). OpenRouter routes need a bounded profile allowlist; a direct provider route is its provider.
 */
export function visionPageRouteRegionProblem(modelUri: string, openAiBaseUrl: string | null | undefined = process.env.OPENAI_BASE_URL): string | null {
  const trimmed = modelUri.trim();
  if (!/^llm:\/\//i.test(trimmed)) return visionRouteRegionProblem(trimmed, profileHosts(trimmed));
  let parsed: ReturnType<typeof parseLlmModelUri>;
  try {
    parsed = parseLlmModelUri(trimmed);
  } catch {
    return `${trimmed} is not a model route`;
  }
  if (isLocalModelProvider(parsed.provider)) return null;
  if (parsed.provider === "private") return privateRouteRegionProblem(trimmed, "vision");
  // OpenAI's own API states a region only for GPT-6 Luna's pool route, under the worker's attested data residency, and
  // only while the base URL the request goes to is that residency's endpoint (openai-residency.ts). Any other OpenAI
  // model, or a drifted base URL, falls through to the provider check below, which refuses it.
  if (parsed.provider === "openai" && isDirectOpenAiLunaModel(trimmed) && isAttestedOpenAiBaseUrl(openAiBaseUrl)) return null;
  if (parsed.provider === "openrouter") return visionRouteRegionProblem(parsed.model, profileHosts(parsed.model));
  return visionRouteRegionProblem(trimmed, [parsed.provider]);
}

/**
 * Why a private (operator-registered) route may not carry customer content: its endpoint must attest a US or EU region
 * (`attestation.region`). An unregistered route is left to the caller's own fail-closed lookup.
 */
export function privateRouteRegionProblem(modelUri: string, capability: "vision" | "embedding" | "text"): string | null {
  const lookup = lookupPrivateModelRoute({ ref: modelUri, capability });
  if (!lookup.ok) return null;
  const region = lookup.route.endpoint.attestation.region;
  return attestedRegion(region) ? null : `${modelUri} is on a private endpoint attesting region "${region}", which is not US or EU`;
}

/**
 * Page reads step down the vision fallback ladder (visionFallbackLadder) when the project names no fallback. On by
 * default; DOCSLURP_VISION_POOL_FALLBACK=off turns it off (a failed read then keeps the page's text, reported as failed).
 */
export function visionPoolFallbackEnabled(env: Env = process.env): boolean {
  return !["off", "0", "false", "no", "disabled"].includes(env.DOCSLURP_VISION_POOL_FALLBACK?.trim().toLowerCase() ?? "");
}

/** A member served a page (`docslurp.capability_pool.served`, labels capability and member). Never throws. */
export function recordPoolServed(capability: PoolCapability, memberId: string | null, pages = 1): void {
  try {
    recordPipelineTelemetry("capability_pool.served", Math.max(0, pages), { capability, member: memberId ?? "unknown" });
  } catch {
    // Telemetry never fails a read.
  }
}

/**
 * The pool moved past `from` (`docslurp.capability_pool.failover`, labels capability, from, to, reason); `to` is null
 * when nothing was left. A routing refusal (no host under the request's constraints, nothing billed) is a failover
 * reason here and never a breaker failure. Never throws.
 */
export function recordPoolFailover(capability: PoolCapability, from: string | null, to: string | null, reason: PoolFailoverReason): void {
  try {
    recordPipelineTelemetry("capability_pool.failover", 1, { capability, from: from ?? "unknown", to: to ?? "none", reason });
    console.warn(`[capability-pools] failover capability=${capability} from=${from ?? "unknown"} to=${to ?? "none"} reason=${reason}`);
  } catch {
    // Telemetry never fails a read.
  }
}
