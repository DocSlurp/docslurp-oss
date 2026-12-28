import { expect, it } from "vitest";
import { diagnosticJson, exceptionDetails, formatLogError } from "./error-details.js";

it("preserves provider, network and database diagnostics in one line", () => {
  const cause = Object.assign(new Error("duplicate\nrow"), { code: "23505", constraint: "unique_id", detail: "id already exists" });
  const error = Object.assign(new Error("operation failed", { cause }), {
    $metadata: { httpStatusCode: 502, requestId: "provider-42", attempts: 2 },
    errno: -111, syscall: "connect", retryable: false, headers: { authorization: "private" },
  });
  const line = formatLogError(error);
  expect(line).not.toMatch(/private|\n/);
  expect(JSON.parse(line)).toMatchObject({
    message: "operation failed", httpStatusCode: 502, requestId: "provider-42", attempts: 2,
    errno: -111, syscall: "connect", retryable: false, stacktrace: expect.stringContaining("error-details.test"),
    cause: { message: "duplicate\nrow", code: "23505", constraint: "unique_id", detail: "id already exists" },
  });
});

it("handles plain throws, hostile getters and bounded error trees", () => {
  const value = { message: "x".repeat(5000), code: 42, get stack() { throw new Error("unreadable"); } };
  expect(exceptionDetails(value)).toEqual({ message: "x".repeat(4000), code: 42 });
  const error = new AggregateError([value], "outer");
  error.errors.push(error);
  expect(formatLogError(error)).toContain("outer");
  expect(formatLogError(new AggregateError(Array(1000).fill(value), "wide")).length).toBeLessThan(18000);
});

it("masks credentials before truncating messages and stack traces", () => {
  const line = formatLogError(new Error("Bearer hiddenAuth dslp_priv_hiddenKey https://host/x?X-Amz-Signature=hiddenSig password=hiddenPass"));
  expect(line).not.toContain("hidden");
});

it("masks credentials in nested diagnostic fields before clipping", () => {
  for (const message of ["api key=TESTPASS", "Cookie: lang=en; session=TESTPASS", "Key (token)=(TESTPASS) already exists",
    "https://site/files?X-Goog-Signature=TESTPASS", 'password="word TESTPASS"', 'client_secret="word TESTPASS"', 'access_token="word TESTPASS"', "Failing row contains (1, first\nsecond, TESTPASS).", "x ".repeat(1990) + "password=TESTPASS"]) {
    expect(formatLogError({ message, detail: message, cause: new Error(message), stack: message })).not.toContain("TESTPASS");
  }
});

it("reserves the root frame and signals a truncated aggregate", () => {
  const error = new AggregateError(Array.from({ length: 20 }, () => new Error("a".repeat(4000))), "b".repeat(4000));
  expect(exceptionDetails(error)).toMatchObject({ stacktrace: expect.stringContaining("error-details.test"), attempts: 20, truncated: true });
});

it("ignores nonnumeric array lengths and bounds oversized diagnostics", () => {
  const length = { valueOf: () => 0, toJSON() { throw new Error("unexpected serialization"); } };
  const errors = new Proxy([], { get: (_, key) => key === "length" ? length : undefined });
  expect(JSON.parse(formatLogError({ message: "original", errors })).message).toBe("original");
  expect(formatLogError("a.".repeat(100000))).toContain("oversized diagnostic omitted");
});

it("preserves JSON boundaries when masking nested headers", () => {
  const line = diagnosticJson({ message: "Cookie: a=one; session=hidden", cause: { code: "EIO", password: "hidden" } }, 16000);
  expect(JSON.parse(line).cause.code).toBe("EIO");
  expect(line).not.toContain("hidden");
});
