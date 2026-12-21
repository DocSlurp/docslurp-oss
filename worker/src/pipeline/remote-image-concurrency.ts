const warned = new Set<string>();

/** DOCSLURP_EXTRACT_IMAGE_CONCURRENCY (1 to 32), or null when unset or invalid (logged once): images keep the ordinary slots. */
export function remoteImageConcurrency(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env.DOCSLURP_EXTRACT_IMAGE_CONCURRENCY?.trim();
  if (!raw) return null;
  if (/^\d{1,2}$/.test(raw) && Number(raw) >= 1 && Number(raw) <= 32) return Number(raw);
  if (!warned.has(raw)) {
    warned.add(raw);
    console.warn(`[extract-markdown] ALERT invalid DOCSLURP_EXTRACT_IMAGE_CONCURRENCY=${JSON.stringify(raw.slice(0, 20))} (1 to 32); images keep the ordinary document slots`);
  }
  return null;
}
