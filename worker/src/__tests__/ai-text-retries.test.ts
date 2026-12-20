import { afterEach, expect, it, vi } from "vitest";

import { generateOpenRouterText } from "../lib/ai.js";
import { runWithProviderRateScope } from "../lib/provider-rate-limit.js";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); });

const completion = (model: string) => Response.json({ id: "g", object: "chat.completion", created: 0, model, provider: "Together",
  choices: [{ index: 0, message: { role: "assistant", content: "Summary." }, finish_reason: "stop" }],
  output: [{ type: "message", id: "m", role: "assistant", content: [{ type: "output_text", text: "Summary.", annotations: [] }] }],
  usage: { input_tokens: 3, output_tokens: 1, cost: 0.01 } });

it("retries a throttled pipeline text call itself, never through the AI SDK's hidden retries, and records the attempts", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const model = "z-ai/glm-5.3-flash";
  const send = vi.fn(async (url: unknown) => {
    if (!String(url).endsWith("/responses") && !String(url).endsWith("/chat/completions")) return new Response("{}", { status: 404 });
    return send.mock.calls.length === 1
      ? new Response(JSON.stringify({ error: { message: "rate limited", code: 429 } }), { status: 429, headers: { "content-type": "application/json" } })
      : completion(model);
  });
  vi.stubGlobal("fetch", send);
  const pending = runWithProviderRateScope({ orgId: "org", allowChinaProviders: true }, () => generateOpenRouterText({ apiKey: "k", model, operation: "document-summary", prompt: "Summarize.", maxOutputTokens: 16, privacyMode: "standard" }));
  await vi.advanceTimersByTimeAsync(2_000);
  const result = await pending;
  const generations = send.mock.calls.filter(([url]) => !String(url).includes("/generation"));
  expect(generations).toHaveLength(2);
  expect(result.usage.metadata).toMatchObject({ attempts: 2, retriedStatuses: [429] });
  expect(warn.mock.calls.some(([line]) => String(line).includes("[ai-retry] provider=openrouter operation=worker.text.document-summary model=z-ai/glm-5.3-flash attempt=1 status=429"))).toBe(true);
});

it("does not retry a request the provider rejected as invalid", async () => {
  const send = vi.fn(async () => new Response(JSON.stringify({ error: { message: "bad request" } }), { status: 400, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", send);
  await expect(runWithProviderRateScope({ orgId: "org", allowChinaProviders: true }, () => generateOpenRouterText({ apiKey: "k", model: "z-ai/glm-5.3-flash", operation: "document-summary", prompt: "Summarize.", maxOutputTokens: 16, privacyMode: "standard" }))).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
});
