import { expect, it } from "vitest";
import { exceptionDetails, formatLogError } from "./error-details.js";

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
