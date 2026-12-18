import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import {
  buildDocumentPreviewPages,
  createDocSlurpClient,
  DocSlurpApiError,
  DocSlurpRunError,
  DocSlurpTimeoutError,
  runOutcome,
  textFirstMarkdown,
} from "../dist/index.js";

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json", ...headers },
});
const client = (fetch, options = {}) => createDocSlurpClient({ apiUrl: "https://example.test/", apiKey: "key", fetch, ...options });

function withEnvironment(values, run) {
  const prevUrl = process.env.DOCSLURP_URL;
  const prevKey = process.env.DOCSLURP_API_KEY;
  const prevProject = process.env.DOCSLURP_PROJECT;
  if ("DOCSLURP_URL" in values) {
    if (values.DOCSLURP_URL === undefined) delete process.env.DOCSLURP_URL;
    else process.env.DOCSLURP_URL = values.DOCSLURP_URL;
  }
  if ("DOCSLURP_API_KEY" in values) {
    if (values.DOCSLURP_API_KEY === undefined) delete process.env.DOCSLURP_API_KEY;
    else process.env.DOCSLURP_API_KEY = values.DOCSLURP_API_KEY;
  }
  if ("DOCSLURP_PROJECT" in values) {
    if (values.DOCSLURP_PROJECT === undefined) delete process.env.DOCSLURP_PROJECT;
    else process.env.DOCSLURP_PROJECT = values.DOCSLURP_PROJECT;
  }
  return Promise.resolve().then(run).finally(() => {
    if (prevUrl === undefined) delete process.env.DOCSLURP_URL; else process.env.DOCSLURP_URL = prevUrl;
    if (prevKey === undefined) delete process.env.DOCSLURP_API_KEY; else process.env.DOCSLURP_API_KEY = prevKey;
    if (prevProject === undefined) delete process.env.DOCSLURP_PROJECT; else process.env.DOCSLURP_PROJECT = prevProject;
  });
}

test("zero-argument client reads server URL and key, captured at construction", async () => {
  await withEnvironment({ DOCSLURP_URL: " https://local.test/ ", DOCSLURP_API_KEY: "env-key" }, async () => {
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (url, init) => {
        assert.equal(url, "https://local.test/v1/runs/run/progress");
        assert.equal(init.headers.get("authorization"), "Bearer env-key");
        assert.equal(init.credentials, "omit");
        return json({ run: { id: "run", status: "completed" } });
      };
      const sdk = createDocSlurpClient();
      process.env.DOCSLURP_API_KEY = "changed";
      process.env.DOCSLURP_URL = "https://changed.test";
      assert.equal((await sdk.getRun("run")).id, "run");
    } finally { globalThis.fetch = originalFetch; }
  });
});

test("missing or blank URL environment defaults to the hosted service", async () => {
  for (const apiUrl of [undefined, "   "]) {
    await withEnvironment({ DOCSLURP_URL: apiUrl, DOCSLURP_API_KEY: undefined }, async () => {
      const sdk = createDocSlurpClient({
        apiKey: "key",
        fetch: async (url, init) => {
          assert.equal(url, "https://docslurp.io/v1/runs/run/progress");
          assert.equal(init.headers.get("authorization"), "Bearer key");
          return json({ run: { id: "run", status: "completed" } });
        },
      });
      assert.equal((await sdk.getRun("run")).id, "run");
    });
  }
});

test("explicit URL and key override environment, including cookie-session opt-out", async () => {
  await withEnvironment({ DOCSLURP_URL: "https://env.test", DOCSLURP_API_KEY: "env-key" }, async () => {
    for (const apiKey of ["explicit", ""]) {
      const sdk = createDocSlurpClient({ apiUrl: "", apiKey, fetch: async (url, init) => {
        assert.equal(url, "/v1/runs/run/progress");
        assert.equal(init.headers.get("authorization"), apiKey ? "Bearer explicit" : null);
        assert.equal(init.credentials, apiKey ? "omit" : "include");
        return json({ run: { id: "run", status: "completed" } });
      } });
      await sdk.getRun("run");
    }
  });
});

test("browser use needs no process global and ignores browser process shims", async () => {
  const compiled = (await readFile(new URL("../dist/sse.js", import.meta.url), "utf8")
    + await readFile(new URL("../dist/search-stream.js", import.meta.url), "utf8")
    + await readFile(new URL("../dist/keys.js", import.meta.url), "utf8")
    + await readFile(new URL("../dist/index.js", import.meta.url), "utf8"))
    .replace(/^import .*$/gm, "").replace(/^export \{[^}]*\} from .*$/gm, "").replace(/^export \* from .*$/gm, "").replace(/^export /gm, "");
  for (const globals of [
    {},
    { window: {}, process: { env: { DOCSLURP_URL: "https://private.test", DOCSLURP_API_KEY: "private-key", DOCSLURP_PROJECT: "private-project" } } },
  ]) {
    const factory = runInNewContext(`${compiled}\ncreateDocSlurpClient`, {
      ...globals, URL, Headers, FormData, AbortController, setTimeout, clearTimeout,
      fetch: async (url, init) => {
        assert.equal(url, init.method === "POST" ? "https://docslurp.io/v1/uploads/bulk" : "https://docslurp.io/v1/runs/run/progress");
        // Browser shims never leak DOCSLURP_PROJECT; the default project is used.
        if (init.method === "POST") assert.equal(init.body.get("project"), "default");
        assert.equal(init.headers.has("authorization"), false);
        assert.equal(init.credentials, "include");
        return json({ run: { id: "run", status: "completed" } });
      },
    });
    const sdk = factory();
    await sdk.getRun("run");
    await sdk.upload({ files: [new File(["text"], "note.txt")] }, { directUpload: false });
  }
});

test("ingestion project precedence is per-call, client, environment, then the default project", async () => {
  for (const environmentProject of [undefined, "env-project"]) {
    await withEnvironment({ DOCSLURP_PROJECT: environmentProject }, async () => {
      for (const configuredProject of [undefined, "client-project", ""]) {
        for (const perCallProject of [undefined, "call-project", ""]) {
          const expected = perCallProject || configuredProject || environmentProject || "default";
          const sdk = client(async (url, init) => {
            if (url.endsWith("/bulk")) assert.equal(init.body.get("project"), expected ?? null);
            else assert.equal(JSON.parse(init.body).project, expected);
            return json({ project: { id: "returned-project" }, run: { id: "run", status: "queued" } });
          }, { project: configuredProject });
          // Repeat calls to prove returned projects do not become implicit defaults.
          for (let attempt = 0; attempt < 2; attempt++) {
            await sdk.upload({ files: [new File(["text"], "note.txt")], project: perCallProject }, { directUpload: false });
            await sdk.ingestUrls({ urls: ["https://example.test/note.txt"], project: perCallProject });
          }
        }
      }
    });
  }
});

test("a named project is sent as project; templateKey or newProject without one asks for a new project", async () => {
  const cases = [
    // The server finds a project by ID, slug or name, or creates one from the name.
    [{ project: "Legal contracts" }, { newProject: false, project: "Legal contracts" }],
    [{ templateKey: "legal-contracts" }, { newProject: true, project: undefined }],
    [{ newProject: true }, { newProject: true, project: undefined }],
    // An explicit project wins over newProject and templateKey.
    [{ newProject: true, project: "ws-1" }, { newProject: false, project: "ws-1" }],
    [{ templateKey: "legal-contracts", project: "Legal contracts" }, { newProject: false, project: "Legal contracts" }],
    [{ project: "   " }, { newProject: false, project: "client-project" }],
    [{}, { newProject: false, project: "client-project" }],
  ];
  for (const [options, expected] of cases) {
    const seen = [];
    const sdk = client(async (url, init) => {
      if (url.endsWith("/bulk")) {
        assert.equal(init.body.has("projectName"), false);
        seen.push({ newProject: init.body.get("newProject") === "true", project: init.body.get("project") ?? undefined });
      } else {
        const body = JSON.parse(init.body);
        assert.equal("projectName" in body, false);
        seen.push({ newProject: Boolean(body.newProject), project: body.project });
      }
      return json({ project: { id: "returned-project" }, run: { id: "run", status: "queued" } });
    }, { project: "client-project" });
    await sdk.upload({ files: [new File(["text"], "note.txt")], ...options }, { directUpload: false });
    await sdk.upload(new Blob(["text"]), { ...options, directUpload: false });
    await sdk.ingestUrls({ urls: ["https://example.test/note.txt"], ...options });
    assert.deepEqual(seen, [expected, expected, expected], JSON.stringify(options));
  }
});

test("upload sends named file, bearer key and project without pipeline options", async () => {
  const sdk = client(async (url, init) => {
    assert.equal(url, "https://example.test/v1/uploads/bulk");
    assert.equal(init.headers.get("authorization"), "Bearer key");
    assert.equal(init.credentials, "omit");
    assert.equal(init.body.get("files").name, "policy.pdf");
    assert.equal(await init.body.get("files").text(), "PDF bytes");
    assert.equal(init.body.get("project"), "project");
    assert.equal(init.body.has("pipeline"), false);
    return json({ run: { id: "run", status: "queued" }, project: { id: "project" } });
  });
  const result = await sdk.upload({ files: [{ filename: "policy.pdf", data: new Blob(["PDF bytes"]) }], project: "project" }, { directUpload: false });
  assert.equal(result.run.id, "run");
});

test("upload accepts a file array, a single file input and streamed data", async () => {
  const uploads = [];
  const sdk = client(async (_url, init) => {
    uploads.push(await Promise.all(init.body.getAll("files").map(async (f) => [f.name, await f.text()])));
    return json({ run: { id: "run" } });
  });
  await sdk.upload([new Blob(["a"]), { filename: "b.txt", data: new Blob(["b"]) }], { directUpload: false });
  await sdk.upload({ filename: "c.txt", data: new Blob(["c"]) }, { directUpload: false });
  await sdk.upload({ filename: "d.txt", data: new Blob(["streamed"]).stream() }, { directUpload: false });
  assert.deepEqual(uploads, [
    [["document-1", "a"], ["b.txt", "b"]],
    [["c.txt", "c"]],
    [["d.txt", "streamed"]],
  ]);
});

test("wait polls progress and returns the completed run", async () => {
  let calls = 0;
  const sdk = client(async (url) => {
    assert.equal(url, "https://example.test/v1/runs/run%2Fid/progress");
    return json({ run: { id: "run/id", status: ++calls === 1 ? "queued" : "completed" } });
  });
  assert.equal((await sdk.waitForRun("run/id", { pollIntervalMs: 1 })).status, "completed");
  assert.equal(calls, 2);
});

test("wait rejects failed and controlled runs with the last run", async () => {
  for (const run of [
    { id: "run", status: "failed", error: "Bad document" },
    { id: "run", status: "queued", controlState: "paused" },
    { id: "run", status: "failed", controlState: "cancelled" },
  ]) {
    await assert.rejects(client(async () => json({ run })).waitForRun("run"), (error) => {
      assert.ok(error instanceof DocSlurpRunError);
      assert.deepEqual(error.run, run);
      return true;
    });
  }
});

test("wait treats a spend-paused run as waiting, not failed, and keeps the pause on timeout", async () => {
  let calls = 0;
  const resumed = client(async () => json({ run: ++calls < 3
    ? { id: "run", status: "processing", controlState: "paused", pauseReason: "credit_exhausted" }
    : { id: "run", status: "completed", controlState: null } }));
  assert.equal((await resumed.waitForRun("run", { pollIntervalMs: 1 })).status, "completed");
  assert.equal(calls, 3);
  const stuck = client(async () => json({ run: { id: "run", status: "processing", controlState: "paused", pauseReason: "org_budget_paused" } }));
  await assert.rejects(stuck.waitForRun("run", { timeoutMs: 15, pollIntervalMs: 100 }), (error) => {
    assert.ok(error instanceof DocSlurpTimeoutError);
    assert.equal(error.run.pauseReason, "org_budget_paused");
    assert.match(error.message, /paused \(org_budget_paused\)/);
    return true;
  });
  // An operator pause (no spend reason) still ends the wait.
  await assert.rejects(client(async () => json({ run: { id: "run", status: "processing", controlState: "paused", pauseReason: null } })).waitForRun("run"), DocSlurpRunError);
});

test("deferred queued processing has a bounded wait and retains state", async () => {
  const sdk = client(async () => json({ run: { id: "run", status: "queued" }, temporal: null }));
  await assert.rejects(sdk.waitForRun("run", { timeoutMs: 15, pollIntervalMs: 100 }), (error) => {
    assert.ok(error instanceof DocSlurpTimeoutError);
    assert.equal(error.run.status, "queued");
    return true;
  });
});

test("timeout aborts an in-flight request", async () => {
  const sdk = client((_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
  }));
  await assert.rejects(sdk.getRun("run", { timeoutMs: 10 }), DocSlurpTimeoutError);
});

test("wait cancellation interrupts polling and preserves caller reason", async () => {
  const controller = new AbortController();
  const reason = new Error("Stop waiting");
  const sdk = client(async () => {
    setTimeout(() => controller.abort(reason), 5);
    return json({ run: { id: "run", status: "queued" } });
  });
  await assert.rejects(sdk.waitForRun("run", { signal: controller.signal }), (error) => error === reason);
});

test("GET retries bounded transient responses", async () => {
  let calls = 0;
  const sdk = client(async () => ++calls < 3 ? json({ error: "Busy" }, 503, { "retry-after": "0" }) : json({ run: { id: "run", status: "completed" } }));
  assert.equal((await sdk.getRun("run")).status, "completed");
  assert.equal(calls, 3);
});

test("permanent errors and exhausted retries preserve status and body", async () => {
  for (const status of [403, 503]) {
    let calls = 0;
    const sdk = client(async () => { calls++; return json({ error: "Unavailable" }, status, { "retry-after": "0" }); });
    await assert.rejects(sdk.getRun("run"), (error) => {
      assert.ok(error instanceof DocSlurpApiError);
      assert.equal(error.status, status);
      assert.deepEqual(error.body, { error: "Unavailable" });
      return true;
    });
    assert.equal(calls, status === 403 ? 1 : 3);
  }
});

test("DocSlurpApiError exposes the native envelope code and request id", async () => {
  const envelope = { error: { code: "chat_disabled", message: "Chat is turned off.", requestId: "req-1" } };
  const sdk = client(async () => json(envelope, 403));
  await assert.rejects(sdk.chat({ project: "project", q: "question" }), (error) => {
    assert.ok(error instanceof DocSlurpApiError);
    assert.equal(error.status, 403);
    assert.equal(error.code, "chat_disabled");
    assert.equal(error.requestId, "req-1");
    assert.deepEqual(error.body, envelope);
    return true;
  });
});

test("DocSlurpApiError exposes buy-credits, auto top-up and billing links from 402 details", async () => {
  const links = { billing: "https://docslurp.io/app/billing", buyCredits: "https://docslurp.io/app/billing#bl-topup", autoTopUp: "https://docslurp.io/app/billing#bl-auto-topup", upgrade: "https://docslurp.io/pricing", docs: "javascript:alert(1)" };
  const envelope = { error: { code: "credit_exhausted", message: "Out of credits.", details: { links }, requestId: "req-2" } };
  const sdk = client(async () => json(envelope, 402));
  await assert.rejects(sdk.chat({ project: "project", q: "question" }), (error) => {
    assert.ok(error instanceof DocSlurpApiError);
    assert.equal(error.code, "credit_exhausted");
    assert.deepEqual(error.links, { billing: links.billing, buyCredits: links.buyCredits, autoTopUp: links.autoTopUp });
    return true;
  });
});

test("DocSlurpApiError leaves code undefined for legacy and non-JSON bodies", async () => {
  for (const response of [() => json({ error: "Forbidden" }, 403), () => json({ error: { issues: [] } }, 403), () => new Response("<h1>bad gateway</h1>", { status: 403 })]) {
    const sdk = client(async () => response());
    await assert.rejects(sdk.getRun("run"), (error) => {
      assert.ok(error instanceof DocSlurpApiError);
      assert.equal(error.code, undefined);
      assert.equal(error.requestId, undefined);
      return true;
    });
  }
});

test("AI calls and unkeyed uploads never retry; keyed upload can retry", async () => {
  for (const method of ["chat", "search", "upload", "ingestUrls"]) {
    let calls = 0;
    const sdk = client(async () => { calls++; return json({ error: "Busy" }, 503, { "retry-after": "0" }); });
    // Direct sessions always send an Idempotency-Key, so a transient 503 on create is retried safely; the bulk path without a key is not.
    const input = method === "upload" ? { files: [new Blob(["data"])] } : { project: "project", q: "question", urls: ["https://example.test/doc"] };
    await assert.rejects(method === "upload" ? sdk.upload(input, { directUpload: false }) : sdk[method](input), DocSlurpApiError);
    assert.equal(calls, 1, method);
  }
  {
    let calls = 0;
    const keys = new Set();
    const sdk = client(async (_url, init) => { calls++; keys.add(new Headers(init.headers).get("idempotency-key")); return json({ error: "Busy" }, 503, { "retry-after": "0" }); });
    await assert.rejects(sdk.upload({ files: [new Blob(["data"])] }), DocSlurpApiError);
    assert.equal(calls, 3, "direct session create is keyed and retried");
    assert.equal(keys.size, 1, "every attempt carries the same key");
  }
  let calls = 0;
  const sdk = client(async (_url, init) => {
    assert.equal(init.headers.get("idempotency-key"), "once");
    return ++calls === 1 ? json({}, 503, { "retry-after": "0" }) : json({ run: { id: "run" } });
  });
  await sdk.upload({ files: [new Blob(["data"])], idempotencyKey: "once" }, { directUpload: false });
  assert.equal(calls, 2);
});

test("cookie sessions and JSON chat transport remain usable", async () => {
  const sdk = createDocSlurpClient({ apiUrl: "https://example.test", apiKey: "", fetch: async (_url, init) => {
    assert.equal(init.credentials, "include");
    assert.equal(init.headers.get("content-type"), "application/json");
    assert.deepEqual(JSON.parse(init.body), { project: "project", q: "question" });
    return json({ answer: "answer", citations: [] });
  } });
  assert.equal((await sdk.chat({ project: "project", q: "question" })).answer, "answer");
});

test("invalid durations fail immediately", async () => {
  assert.throws(() => client(async () => json({}), { timeoutMs: 0 }), RangeError);
  await assert.rejects(client(async () => json({})).waitForRun("run", { timeoutMs: Infinity }), RangeError);
});

test("public API error messages hide provider billing and proxy details while retaining the body", async () => {
  const raw = { error: "OpenRouter insufficient credits; postgres://private-host/db" };
  const sdk = client(async () => json(raw, 402));
  await assert.rejects(sdk.getRun("run"), error => {
    assert.equal(error.status, 402);
    assert.deepEqual(error.body, raw);
    assert.match(error.message, /needs credits/);
    assert.doesNotMatch(error.message, /OpenRouter|postgres|private-host/);
    return true;
  });
  const malformed = client(async () => new Response("<html>private gateway</html>", { status: 400, headers: { "content-type": "application/json" } }));
  await assert.rejects(malformed.getRun("run"), error => {
    assert.ok(error instanceof DocSlurpApiError);
    assert.equal(error.body, "<html>private gateway</html>");
    assert.doesNotMatch(error.message, /gateway|html/);
    return true;
  });
});

test("server runtimes label requests with the X-DocSlurp-Client analytics tag", async () => {
  let seen;
  const sdk = client(async (_url, init) => {
    seen = new Headers(init.headers);
    return new Response(JSON.stringify({ projects: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  await sdk.listProjects().catch(() => {});
  assert.equal(seen.get("x-docslurp-client"), "sdk");
  assert.equal(seen.get("authorization"), "Bearer key");
});

test("upload and uploadUrls send the processing quality as pipeline.quality", async () => {
  const sent = [];
  const sdk = client(async (url, init) => {
    if (String(url).endsWith("/url")) sent.push(JSON.parse(init.body).pipeline);
    else if (init.body instanceof FormData) sent.push(JSON.parse(init.body.get("pipeline")));
    return json({ run: { id: "run", status: "queued" }, documents: [], project: { id: "w", name: "W" } });
  });
  await sdk.upload({ files: [new File(["text"], "note.txt")], quality: "fast" }, { directUpload: false });
  await sdk.uploadUrls({ urls: ["https://example.test/a.pdf"], quality: "good" });
  assert.deepEqual(sent, [{ quality: "fast" }, { quality: "good" }]);
  // Without quality the project setting applies: no pipeline field is sent.
  await sdk.uploadUrls({ urls: ["https://example.test/b.pdf"] });
  assert.equal(sent[2], undefined);
});

test("upload and uploadUrls send quality and visuals in the current names", async () => {
  const pipelines = [];
  const currentNames = client(async (url, init) => {
    if (String(url).endsWith("/url")) pipelines.push(JSON.parse(init.body).pipeline);
    else if (init.body instanceof FormData) pipelines.push(JSON.parse(init.body.get("pipeline")));
    return json({ run: { id: "run", status: "queued" }, documents: [], project: { id: "w", name: "W" } });
  });
  await currentNames.upload({ files: [new File(["text"], "note.txt")], quality: "fastest", visuals: "none" }, { directUpload: false });
  await currentNames.uploadUrls({ urls: ["https://example.test/a.pdf"], quality: "smart", visuals: "charts-ai" });
  assert.deepEqual(pipelines, [{ quality: "fastest", visuals: "none" }, { quality: "smart", visuals: "charts-ai" }]);
});

test("wait returns a completed run with failed documents as partial, and can treat it as an error", async () => {
  const partial = { id: "run", status: "completed", totalDocuments: 10, failedDocuments: 5, outcome: "partial" };
  const returned = await client(async () => json({ run: partial })).waitForRun("run", { pollIntervalMs: 1 });
  assert.equal(returned.status, "completed");
  assert.equal(runOutcome(returned), "partial");
  await assert.rejects(client(async () => json({ run: partial })).waitForRun("run", { failOnDocumentFailures: true }), (error) => {
    assert.ok(error instanceof DocSlurpRunError);
    assert.match(error.message, /5 of 10 documents in this run failed/);
    assert.deepEqual(error.run, partial);
    return true;
  });
  assert.equal(runOutcome({ status: "completed", failedDocuments: 2 }), "partial");
  assert.equal(runOutcome({ status: "completed", failedDocuments: 0 }), "succeeded");
  assert.equal(runOutcome({ status: "failed" }), "failed");
  assert.equal(runOutcome({ status: "processing" }), null);
  assert.equal(runOutcome({ status: "completed", failedDocuments: 3, totalDocuments: 3 }), "failed");
  const allFailed = { id: "run", status: "completed", totalDocuments: 3, failedDocuments: 3, outcome: "failed" };
  await assert.rejects(client(async () => json({ run: allFailed })).waitForRun("run", { failOnDocumentFailures: true }), /Every document in this run failed/);
  const clean = { id: "run", status: "completed", totalDocuments: 2, failedDocuments: 0, outcome: "succeeded" };
  assert.equal((await client(async () => json({ run: clean })).waitForRun("run", { failOnDocumentFailures: true })).status, "completed");
});

test("speedBoost serializes choices across chat, reprocessing, uploads, and full-index transports", async () => {
  const bodies = [];
  const sdk = client(async (_url, init) => { bodies.push(JSON.parse(init.body)); return Response.json({ run: { id: "run" } }); });
  await sdk.chat({ q: "question" });
  await sdk.chat({ q: "question", speedBoost: true });
  await sdk.chat({ q: "question", speedBoost: false });
  await sdk.reprocessRun("run", { speedBoost: true });
  assert.equal(Object.hasOwn(bodies[0], "speedBoost"), false);
  assert.deepEqual(bodies.slice(1).map((b) => b.speedBoost), [true, false, true]);

  const uploadCalls = [];
  const uploadSdk = client(async (_url, init) => { uploadCalls.push(init.body); return Response.json({ documents: [], run: { id: "run" } }); });
  await uploadSdk.upload({ urls: ["https://example.com/document"], speedBoost: true });
  await uploadSdk.upload(new Blob(["document"]), { filename: "doc.txt", directUpload: false, speedBoost: false });
  assert.equal(JSON.parse(uploadCalls[0]).speedBoost, true);
  assert.equal(uploadCalls[1].get("speedBoost"), "false");

  bodies.length = 0;
  for (const speedBoost of [undefined, false, true]) {
    const input = speedBoost === undefined ? {} : { speedBoost };
    await sdk.estimateIndexingMode("full", input);
    await sdk.setIndexingModeEstimate("visual", input);
    await sdk.fullIndex(input);
    await sdk.fullIndexDocument("doc", input);
    await sdk.fullIndexEstimate(input);
    await sdk.fullIndexEstimate({ documentId: "doc", ...input });
    for (const body of bodies.splice(0)) {
      assert.equal(body.speedBoost, speedBoost);
      assert.equal(Object.hasOwn(body, "speedBoost"), speedBoost !== undefined);
    }
  }
});

test("buildDocumentPreviewPages maps rendered pages, deduplicates URIs, and excludes quality cache slots", () => {
  const pages = buildDocumentPreviewPages({ documentId: "doc", artifacts: [
    { slot: "doc:page-7", uri: "s3://bucket/page-7.png", url: "https://test/page-7.png?signature=abc" },
    { slot: "doc:page-2", uri: "s3://bucket/page-2.png", url: "https://test/page-2.png" },
    { slot: "other:page-1", uri: "s3://bucket/page-1.png", url: "/unrelated.png" },
    { slot: "doc:markdown", uri: "s3://bucket/text.md", url: "/text.md" },
  ], manifest: { render: { pages: [{ pageNumber: 7, widthPx: 700, heightPx: 900 }] } } });
  assert.deepEqual(pages.map((page) => page.pageNumber), [7, 2]);
  assert.equal(pages[0].widthPx, 700);
  assert.equal(pages[0].imageUrl, "https://test/page-7.png?signature=abc");

  const unknown = buildDocumentPreviewPages({ documentId: "doc", artifacts: [
    { slot: "doc:image", uri: "s3://bucket/photo.png", url: "/photo.png" },
    { slot: "doc:image-copy", uri: "s3://bucket/photo.png", url: "/photo.png" },
  ], manifest: null });
  assert.equal(unknown.length, 1);
  assert.equal(unknown[0].pageNumber, null);

  const cached = buildDocumentPreviewPages({ documentId: "doc", artifacts: [
    { slot: "doc:page-3", uri: "s3://bucket/v2-200dpi/page-3.png", url: "/reader.png" },
    { slot: "doc:raster-v2-reader-page-3", uri: "s3://bucket/v2-200dpi/page-3.png", url: "/reader-copy.png" },
    { slot: "doc:raster-v3-reader-120dpi-page-3", uri: "s3://bucket/v3-120dpi/page-3.png", url: "/v3-reader-copy.png" },
    { slot: "doc:raster-v3-export-250dpi-page-3", uri: "s3://bucket/v3-250dpi/page-3.png", url: "/v3-export.png" },
    { slot: "doc:raster-v2-export-page-3", uri: "s3://bucket/v2-300dpi/page-3.png", url: "/export.png" },
  ], manifest: null });
  assert.equal(cached.length, 1);
  assert.equal(cached[0].pageNumber, 3);
  assert.equal(cached[0].imageUrl, "/reader.png");
});

test("textFirstMarkdown requires aligned legible layers and separates estimated grids and Office context", () => {
  const text = "annual costs ".repeat(10);
  const rich = text + " chart";
  assert.equal(textFirstMarkdown(rich + "\fscan", "pdf", text + "\f"), text + "\fscan");
  for (const native of ["annual ", text + "\f", text + "\ufffd", "costs ".repeat(20)]) {
    assert.equal(textFirstMarkdown(rich, "pdf", native), rich);
  }
  for (const page of [rich + " $$x$$", rich + "\n```mermaid\nchart\n```"]) {
    assert.equal(textFirstMarkdown(page, "pdf", text), page);
  }
  const table = "|date|value|\n|---|---|\n|May|≈3|\n|June|approximately 4|\n";
  assert.equal(textFirstMarkdown("before\n" + table + "after", "pdf"), "before\nafter");
  const exact = table.replace("≈", "");
  assert.equal(textFirstMarkdown(exact, "pdf"), exact);
  const note = "Text\n## Office source context\n\nSource-authored metadata and structural context; links were not fetched, charts were not rendered, and formulas were not recalculated.";
  assert.equal(textFirstMarkdown(note, "docx"), "Text\n");
  assert.equal(textFirstMarkdown(note, "html"), note);
  assert.equal(textFirstMarkdown("Chart (Approximate values: 1:2 2:4 3:6)", "pdf"), "Chart ");
});
