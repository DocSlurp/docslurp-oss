/** Credentials and secrets that can appear in error text, provider responses or attributes. */
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\b(Bearer|Basic)\s+[^\s"',;}]+/gi, "$1 [redacted]"],
  [/\b(?:sk|rk)[-_][A-Za-z0-9_-]+/g, "[redacted]"],
  [/\b(dslp_(?:priv|pub)_|dslp_|whsec_|re_|fm[12]_|AKIA|ASIA)[A-Za-z0-9_-]{6,}/g, "$1[redacted]"],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^:/@\s]*:[^@\s/]+@/gi, "$1[redacted]@"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[redacted-jwt]"],
  [/(api\.telegram\.org\/bot)[^/\s"']+/gi, "$1[redacted]"],
  [/([?&](?:key|sig|signature|credential|auth)=)[^&\s"']+/gi, "$1[redacted]"],
  [/(X-Amz-(?:Signature|Credential|Security-Token)=)[^&\s"']+/gi, "$1[redacted]"],
  [/((?:password|passwd|secret|secret_access_key|api[._-]?key|access[._-]?token|refresh[._-]?token|session[._-]?token|token|cookie|set-cookie|authorization)["'\s]*[:=]\s*["']?)[^\s"',;&]+/gi, "$1[redacted]"],
  // The Lance S3 proxy's per-process caller secret: Lance prints request URLs in its storage errors.
  [/(\bhttp:\/\/127\.0\.0\.1:\d+\/)[0-9a-f]{64}/g, "$1[redacted]"],
];

/** Text for spans and logs: credentials scrubbed, length capped. Messages and stacks are what support needs to act on a failure. */
export function safeErrorText(value: unknown, max: number): string {
  let text = String(value ?? "");
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement);
  return text.slice(0, max);
}

export const redactExceptionText = (value: string): string => safeErrorText(value, 16000);

// Only scalar diagnostics. Never traverse a client, request, headers, environment or input buffer.
const fields = [
  "code", "status", "statusCode", "errno", "syscall", "address", "port", "hostname", "path",
  "signal", "exitCode", "severity", "schema", "table", "column", "constraint", "routine",
  "detail", "hint", "position", "reason", "rule", "kind", "typeId", "constraint_name", "table_name", "requestId", "request_id", "provider", "model",
  "isRetryable", "retryable", "attempts", "httpStatusCode", "extendedRequestId", "totalRetryDelay",
];

function read(value: object, key: string): unknown {
  try { return Reflect.get(value, key); } catch { return undefined; }
}

/** Bounded across the whole cause/aggregate tree, including cyclic SDK errors. */
export function exceptionDetails(error: unknown): Record<string, unknown> {
  let remaining = 16000;
  let nodes = 12;
  const seen = new Set<object>();
  function text(value: unknown, max: number): string {
    const result = safeErrorText(value, Math.min(max, remaining));
    remaining -= result.length;
    return result;
  }
  function visit(value: unknown, depth: number): Record<string, unknown> {
    nodes--;
    if (!value || typeof value !== "object") return { message: text(String(value), 4000) };
    if (depth >= 6 || seen.has(value)) return { message: "[cycle or cause depth limit]" };
    seen.add(value);
    const result: Record<string, unknown> = {};
    const name = read(value, "name");
    const message = read(value, "message");
    if (typeof name === "string") result.type = text(name, 200);
    if (typeof message === "string") result.message = text(message, 4000);
    const metadata = read(value, "$metadata");
    for (const key of fields) {
      const field = read(value, key) ?? (metadata && typeof metadata === "object" ? read(metadata, key) : undefined);
      if (typeof field === "string") result[key] = text(field, key === "detail" ? 4000 : 500);
      else if (typeof field === "number" || typeof field === "boolean") result[key] = field;
      else if (typeof field === "bigint") result[key] = text(String(field), 200);
    }
    const cause = read(value, "cause") ?? read(value, "lastError");
    if (cause !== undefined && nodes > 0 && remaining) result.cause = visit(cause, depth + 1);
    const errors = read(value, "errors");
    if (Array.isArray(errors)) {
      const children = [];
      result.attempts ??= errors.length;
      for (let i = 0; i < Math.min(10, errors.length) && nodes > 0 && remaining; i++) {
        if (!seen.has(errors[i])) children.push(visit(errors[i], depth + 1));
      }
      if (children.length) result.errors = children;
    }
    const stack = read(value, "stack");
    if (typeof stack === "string" && remaining) result.stacktrace = text(stack, 4000);
    if (!Object.keys(result).length) result.message = "Unknown thrown object";
    return result;
  }
  try { return visit(error, 0); } catch { return { message: "Unreadable thrown value" }; }
}

/** Keep a failure on one line even for multiline SQL, stack traces and untrusted messages. */
export function formatLogError(error: unknown): string {
  return JSON.stringify(exceptionDetails(error));
}
