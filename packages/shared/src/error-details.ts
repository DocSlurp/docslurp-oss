/** Credentials and secrets that can appear in error text, provider responses or attributes. */
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/(\b(?:set-cookie|cookie)["']?\s*[:=]\s*)[^\r\n]*/gi, "$1[redacted]"],
  [/(Failing row contains )\([\s\S]*/gi, "$1[redacted]"],
  [/(\bKey \((?=[^)]{0,256}(?:password|token|secret|api[ _-]?key))[^)]{1,512}\)=\()[^\r\n]*/gi, "$1[redacted])"],
  [/(\b(?:[a-z0-9]+[._-]){0,6}(?:password|passwd|secret|secret_access_key|api[ ._-]?key|token|authorization)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?)/gi, "$1[redacted]"],
  [/\b(Bearer|Basic)\s+[^\s"',;}]+/gi, "$1 [redacted]"],
  [/\b(?:sk|rk)[-_][A-Za-z0-9_-]+/g, "[redacted]"],
  [/\b(dslp_(?:priv|pub)_|dslp_|whsec_|re_|fm[12]_|AKIA|ASIA)[A-Za-z0-9_-]{6,}/g, "$1[redacted]"],
  [/(\b[a-z][a-z0-9+.-]{0,31}:\/\/)[^:/@\s]*:[^@\s/]+@/gi, "$1[redacted]@"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[redacted-jwt]"],
  [/(api\.telegram\.org\/bot)[^/\s"']+/gi, "$1[redacted]"],
  [/([?&](?:key|sig|signature|credential|auth)=)[^&\s"']+/gi, "$1[redacted]"],
  [/(X-(?:Amz|Goog)-(?:Signature|Credential|Security-Token)=)[^&\s"']+/gi, "$1[redacted]"],
  [/((?:password|passwd|secret|secret_access_key|api[ ._-]?key|access[._-]?token|refresh[._-]?token|session[._-]?token|token|cookie|set-cookie|authorization)["'\s]*[:=]\s*["']?)[^\s"',;&]+/gi, "$1[redacted]"],
  // The Lance S3 proxy's per-process caller secret: Lance prints request URLs in its storage errors.
  [/(\bhttp:\/\/127\.0\.0\.1:\d+\/)[0-9a-f]{64}/g, "$1[redacted]"],
];

/** Text for spans and logs: credentials scrubbed, length capped. Messages and stacks are what support needs to act on a failure. */
export function safeErrorText(value: unknown, max: number): string {
  let text = String(value ?? "");
  if (text.length > 128_000) return "[oversized diagnostic omitted]".slice(0, max);
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement);
  return text.slice(0, max);
}

export const redactExceptionText = (value: string): string => safeErrorText(value, 16000);

// Only scalar diagnostics. Never traverse a client, request, headers, environment or input buffer.
const fields = [
  "code", "requestId", "request_id", "status", "statusCode", "errno", "syscall", "address", "port", "hostname", "path",
  "signal", "exitCode", "severity", "schema", "table", "column", "constraint", "routine",
  "detail", "hint", "position", "reason", "rule", "kind", "typeId", "constraint_name", "table_name", "provider", "model",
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
    // V8 repeats the message before the first frame. Keep frames even for a
    // full-length message and reserve them before traversing retry histories.
    const stack = read(value, "stack");
    if (typeof stack === "string" && remaining) {
      const frame = stack.length <= 128_000 ? stack.search(/\n[ \t]*at /) : -1;
      result.stacktrace = text(frame < 0 ? stack : stack.slice(frame + 1), depth ? 1200 : 4000);
    }
    const metadata = read(value, "$metadata");
    for (const key of fields) {
      if (!remaining) { result.truncated = true; break; }
      const field = read(value, key) ?? (metadata && typeof metadata === "object" ? read(metadata, key) : undefined);
      if (typeof field === "string") result[key] = text(field, key === "detail" ? 4000 : 500);
      else if (typeof field === "number" || typeof field === "boolean") result[key] = field;
      else if (typeof field === "bigint") result[key] = text(String(field), 200);
    }
    const cause = read(value, "cause") ?? read(value, "lastError");
    if (cause !== undefined && nodes > 0 && remaining) result.cause = visit(cause, depth + 1);
    const errors = read(value, "errors");
    if (Array.isArray(errors)) {
      const length = read(errors, "length");
      const children = [];
      if (typeof length === "number" && Number.isSafeInteger(length) && length >= 0) {
        result.attempts ??= length;
        let i = 0;
        for (; i < Math.min(10, length) && nodes > 0 && remaining; i++) {
          const child = read(errors, String(i));
          if (!child || typeof child !== "object" || !seen.has(child)) children.push(visit(child, depth + 1));
        }
        if (i < length) result.truncated = true;
      }
      if (children.length) result.errors = children;
    }
    if (cause !== undefined && !result.cause) result.truncated = true;
    if (!Object.keys(result).length) result.message = "Unknown thrown object";
    return result;
  }
  try { return visit(error, 0); } catch { return { message: "Unreadable thrown value" }; }
}

/** Keep a failure on one line even for multiline SQL, stack traces and untrusted messages. */
export function formatLogError(error: unknown): string {
  try { return JSON.stringify(exceptionDetails(error)); }
  catch { return '{"message":"Unreadable thrown value"}'; }
}

export function isCredentialField(key: string): boolean {
  return /(?:authorization|cookie|password|passwd|secret|secret[._-]?access[._-]?key|api[ ._-]?key|token|signature)$/i.test(key);
}

/** Redact inside JSON strings so masks cannot swallow delimiters or leave partial JSON. */
export function diagnosticJson(value: unknown, limit: number): string {
  try {
    const json = JSON.stringify(value, (key, field) => {
      if (isCredentialField(key)) return "[redacted]";
      return typeof field === "string" ? redactExceptionText(field) : field;
    });
    return json && json.length <= limit ? json : '{"truncated":true}';
  } catch { return '{"unreadable":true}'; }
}
