import { createReadStream } from "node:fs";
import { createDocSlurpClient } from "@docslurp/sdk";

// Usage: node quickstart.mjs ./employee-handbook-v47.pdf "Does our handbook mention export controls?"
const [filename, q = "What are the key points in this document?"] = process.argv.slice(2);
if (!filename) throw new Error("Pass a document path: node quickstart.mjs ./employee-handbook-v47.pdf");
if (!process.env.DOCSLURP_API_KEY) throw new Error("Set DOCSLURP_API_KEY first.");

// Without DOCSLURP_PROJECT, upload and search use your organization's default project.
const client = createDocSlurpClient();
const { project, run, warnings } = await client.upload(createReadStream(filename));
// Save these IDs before waiting: processing can outlive this process.
console.error(JSON.stringify({ projectId: project.id, projectSlug: project.slug, runId: run.id }));
for (const warning of warnings ?? []) console.error(warning);
await client.waitForRun(run.id, { timeoutMs: 600_000 });

const evidence = await client.search({ q, limit: 5 });
if (evidence.availability?.status !== "complete") {
  console.error("Check corpus availability:", evidence.availability);
}
// Keep the complete response: citations, availability, and search session ID.
console.log(JSON.stringify(evidence, null, 2));
