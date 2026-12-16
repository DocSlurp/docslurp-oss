import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("records effective quality and downloads only from the file proxy", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "pdf-fidelity-"));
  const input = join(scratch, "input");
  const output = join(scratch, "output");
  const requests = [];
  let submissions = 0;
  const server = createServer(async (req, res) => {
    requests.push(req.url);
    for await (const _chunk of req) { }
    const url = req.url;
    let result;
    if (req.headers.authorization !== "Bearer stub-key") {
      res.writeHead(401).end();
      return;
    }
    if (url === "/v1/extracts/bulk") {
      const id = String(++submissions);
      result = { run: { id }, documents: [{ id }] };
    } else if (url.endsWith("/progress")) {
      result = { run: { status: "completed", extraction: { quality: "fastest", visuals: "none", readsPages: false } } };
    } else if (url.startsWith("/v1/documents/")) {
      const id = url.split("/").at(-1);
      const path = id === "1" ? "/v1/files/manifest" : "/outside-file-proxy";
      result = { document: { status: "completed" }, artifacts: [{ slot: id + ":markdown", url: path }] };
    } else if (url === "/v1/files/manifest") {
      res.end("# MVIDIA manifest");
      return;
    } else {
      res.writeHead(404).end();
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(result));
  });
  try {
    await mkdir(input);
    await writeFile(join(input, "MVIDIA-manifest.pdf"), "%PDF-1.7\n");
    await writeFile(join(input, "MVIDIA-order.pdf"), "%PDF-1.7\n");
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const script = fileURLToPath(new URL("run.mjs", import.meta.url));
    const child = spawn(process.execPath, [script, input, output, "--timeout-seconds", "5"], {
      env: {
        ...process.env,
        DOCSLURP_URL: `http://127.0.0.1:${server.address().port}`,
        DOCSLURP_API_KEY: "stub-key",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const exit = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    assert.equal(exit, 2, stderr);
    assert.match(stderr, /quality fastest \(requested smartest\)/);
    assert.match(stderr, /expected a Markdown artifact/i);
    assert.equal(await readFile(join(output, "MVIDIA-manifest.md"), "utf8"), "# MVIDIA manifest");
    const journal = (await readFile(join(output, "run.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.equal(journal.find(row => row.status === "completed").extraction.quality, "fastest");
    assert.equal(journal.find(row => row.status === "failed").stage, "download");
    assert.equal(requests.includes("/outside-file-proxy"), false);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(scratch, { recursive: true, force: true });
  }
});
