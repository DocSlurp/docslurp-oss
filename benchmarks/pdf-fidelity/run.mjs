import { createHash, randomUUID } from "node:crypto";
import { openAsBlob } from "node:fs";
import { mkdir, readdir, writeFile, appendFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

const qualities = ["fastest", "auto", "smartest"];
const visuals = ["none", "figures", "charts", "charts-ai"];

function extractionSettings(extraction) {
  if (!qualities.includes(extraction?.quality)) return null;
  return {
    quality: extraction.quality,
    visuals: visuals.includes(extraction.visuals) ? extraction.visuals : null,
    readsPages: typeof extraction.readsPages === "boolean" ? extraction.readsPages : null,
    legacy: extraction.legacy === true,
  };
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      quality: { type: "string", default: "smartest" },
      project: { type: "string" },
      "timeout-seconds": { type: "string", default: "600" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log("node run.mjs PDF_DIR OUTPUT_DIR [--quality fastest|auto|smartest] [--project PROJECT] [--timeout-seconds SECONDS]");
    return 0;
  }
  const [input, output] = positionals;
  const timeout = Number(values["timeout-seconds"]);
  if (positionals.length !== 2 || !qualities.includes(values.quality) ||
      !Number.isInteger(timeout) || timeout < 1 || timeout > 86_400) {
    throw new Error("Invalid arguments. See --help.");
  }
  const key = process.env.DOCSLURP_API_KEY;
  if (!key) throw new Error("Set DOCSLURP_API_KEY to a server key with ingest and artifacts scopes.");
  const base = new URL(process.env.DOCSLURP_URL ?? "https://docslurp.io");
  if (base.href !== base.origin + "/" || base.username || base.password ||
      !(base.protocol === "https:" || (base.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)))) {
    throw new Error("DOCSLURP_URL must be an HTTPS origin or a loopback HTTP origin.");
  }

  const entries = await readdir(input, { withFileTypes: true });
  const files = entries.filter(entry => entry.isFile() && /\.pdf$/i.test(entry.name)).map(entry => entry.name).sort();
  if (!files.length) throw new Error("No PDFs found in the input directory.");
  if (files.some(name => /[\\:\r\n]/.test(name))) throw new Error("PDF names must omit backslashes, colons, and newlines.");
  const targets = files.map(name => name.replace(/\.pdf$/i, ".md"));
  if (new Set(targets.map(name => name.toLowerCase())).size !== targets.length) {
    throw new Error("PDF names produce conflicting Markdown filenames.");
  }
  await mkdir(output, { mode: 0o700 });
  const journal = join(output, "run.jsonl");
  await writeFile(join(output, "settings.json"), JSON.stringify({
    quality: values.quality, project: values.project ?? null, apiOrigin: base.origin,
    startedAt: new Date().toISOString(), files,
  }, null, 2) + "\n");
  const log = row => appendFile(journal, JSON.stringify(row) + "\n");
  const headers = { Authorization: `Bearer ${key}` };
  async function api(path, signal, init = {}) {
    const response = await fetch(new URL(path, base), {
      ...init, signal, redirect: "error", headers: { ...headers, ...init.headers },
    });
    if (!response.ok) throw new Error(`DocSlurp HTTP ${response.status}`);
    return response.json();
  }

  let failures = 0;
  for (const [index, name] of files.entries()) {
    const started = performance.now();
    const signal = AbortSignal.timeout(timeout * 1_000);
    const record = { file: name, requestId: randomUUID() };
    let stage = "read";
    try {
      const blob = await openAsBlob(join(input, name), { type: "application/pdf" });
      const sha = createHash("sha256");
      for await (const chunk of blob.stream()) sha.update(chunk);
      record.sha256 = sha.digest("hex");
      const form = new FormData();
      form.append("files", blob, name);
      form.set("notifyEmail", "false");
      form.set("pipeline", JSON.stringify({ quality: values.quality }));
      if (values.project) form.set("project", values.project);
      stage = "submit";
      await log({ ...record, status: "submitting" });
      const accepted = await api("/v1/extracts/bulk", signal, {
        method: "POST", body: form, headers: { "Idempotency-Key": record.requestId },
      });
      record.runId = accepted.run?.id;
      record.extractId = accepted.extract?.id;
      record.documentId = accepted.documents?.[0]?.id;
      record.extraction = extractionSettings(accepted.run?.extraction);
      await log({ ...record, status: "accepted" });
      if (!record.runId || !record.documentId) throw new Error("Response did not identify the run and document.");

      stage = "poll";
      for (;;) {
        const { run } = await api(`/v1/runs/${encodeURIComponent(record.runId)}/progress`, signal);
        record.extraction = extractionSettings(run.extraction) ?? record.extraction;
        const terminalFailures = ["failed", "paused", "cancelled", "dead-letter"];
        if (terminalFailures.includes(run.status) || terminalFailures.includes(run.controlState)) {
          throw new Error("Run stopped before completion.");
        }
        if (run.status === "completed") break;
        await delay(2_000, undefined, { signal });
      }

      stage = "download";
      const detail = await api(`/v1/documents/${encodeURIComponent(record.documentId)}`, signal);
      if (detail.document?.status !== "completed") throw new Error("Document did not complete.");
      const link = detail.artifacts?.find(artifact => artifact.slot === `${record.documentId}:markdown`)?.url;
      if (!link) throw new Error("No Markdown artifact was returned.");
      const url = new URL(link, base);
      if (url.origin !== base.origin || url.protocol !== base.protocol ||
          url.username || url.password || !url.pathname.startsWith("/v1/files/")) {
        throw new Error("Expected a Markdown artifact on the configured API's file proxy.");
      }
      const response = await fetch(url, { signal, headers, redirect: "error" });
      if (!response.ok) throw new Error(`Artifact HTTP ${response.status}`);
      const markdown = new TextDecoder("utf-8", { fatal: true }).decode(await response.arrayBuffer());
      stage = "save";
      await writeFile(join(output, targets[index]), markdown, { flag: "wx" });
      await log({ ...record, status: "completed", output: targets[index], elapsedMs: Math.round(performance.now() - started) });
      console.log(`Saved ${JSON.stringify(name)}`);
      const effectiveQuality = record.extraction?.legacy ? null : record.extraction?.quality;
      if (effectiveQuality !== values.quality) {
        failures++;
        console.error(`${JSON.stringify(name)} ran with quality ${effectiveQuality ?? "unverified"} (requested ${values.quality}).`);
      }
    } catch (error) {
      failures++;
      const reason = signal.aborted ? "timeout" : error.message.replace(/https?:\/\/\S+/g, "[URL]");
      await log({ ...record, status: "failed", stage, reason, elapsedMs: Math.round(performance.now() - started) });
      console.error(`${JSON.stringify(name)} failed during ${stage}: ${reason}`);
    }
  }
  return failures ? 2 : 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
