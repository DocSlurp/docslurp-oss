<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/docslurp-mark-inverse.svg">
  <img src="docs/brand/docslurp-mark-dark.svg" width="72" alt="DocSlurp logo">
</picture>

# DocSlurp

Send DocSlurp any file. Get back page-by-page Markdown and structured fields, hybrid search and RAG context, and a chat endpoint whose answers cite the page they came from.

1. **Ingest and extraction:** PDFs, Office files, EPUBs, HTML, images, audio and video become page-by-page Markdown, page images, chunks and, against a JSON schema, structured fields.
2. **RAG search:** hybrid search and RAG context with page citations, over REST, the SDK, the CLI, MCP and drop-in Algolia, Meilisearch, Typesense and Pagefind clients.
3. **Configurable chat endpoint:** cited answers from `/v1/chat` and the OpenAI-compatible `/v1/chat/completions`, with streaming and per-project settings.

This repository provides the processing runtime, artifact processor CLI and TypeScript API, shared contracts, and client SDKs. The hosted HTTP API, durable jobs, and dashboard are developed separately.

## What is in this repository

| Path | What it is | License |
| --- | --- | --- |
| `worker/` | Document processing runtime: parsing, OCR, chunking, embedding, indexing, extraction | MIT |
| `packages/cli` | `@docslurp/cli`: upload files, watch runs, retrieve cited evidence | MIT |
| `packages/contrib-algolia-server` | Server-side Algolia-style sync adapter | MIT |
| `packages/sdk` (incl. `@docslurp/sdk/embed`), `contrib-astro`, `contrib-search-compat`, `shared` | TypeScript SDK and embeddable widgets, Astro component, Algolia/Meilisearch/Typesense/Pagefind-compatible clients, shared contracts | MIT |
| `packages/contrib-wordpress` | WordPress search plugin | MIT |

## Standalone processing

Build the worker and run the [artifact processor](docs/integration/artifact-processor.md) with a configured parser VM.
The CLI and the TypeScript binding process files without an application account, application database, or Temporal server.

The former bundled API and worker Compose setup is retired. Its last pre-retirement instructions remain available in
[the earlier repository tree](https://github.com/DocSlurp/docslurp-oss/tree/8dc734e2/docs/self-host).

## Use it

```js
import { createReadStream } from "node:fs";
import { createDocSlurpClient } from "@docslurp/sdk";

const client = createDocSlurpClient(); // reads DOCSLURP_API_KEY (and DOCSLURP_URL for self-host)
const { run } = await client.upload(createReadStream("employee-handbook-v47.pdf"));
await client.waitForRun(run.id);

for await (const hit of client.search({ q: "How serious serious are export controls?" })) {
  console.log(hit.text, hit.citation); // citation names the document and page
}
```

## Packages

Every package has an official docs page, a source folder in this repository and an npm listing. See the [package index](https://docslurp.io/docs/packages) for the full set, for example [`@docslurp/sdk`](https://docslurp.io/docs/packages/sdk) and [`@docslurp/cli`](https://docslurp.io/docs/packages/cli).

## Develop

```sh
pnpm install
pnpm typecheck && pnpm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Contributions require signing the [CLA](CLA.md). Security, conduct, licensing and trademark questions: **legal@docslurp.io**.

## License

DocSlurp is open source under the [MIT License](LICENSE): the worker, schema, CLI, SDKs, clients, shared contracts and the WordPress plugin. There are no usage, compute or deployment limits.

- Earlier versions keep the licenses they were published under (SSPL-1.0 or BUSL-1.1 for server, worker and CLI releases before this change; Apache-2.0 for 0.1.x packages).
- Third-party components keep their own licenses. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and [docs/licensing.md](docs/licensing.md).

"DocSlurp" and the DocSlurp logo are trademarks of 17th Street Labs, LLC (unregistered, registration pending); the licenses above do not grant rights to them. See [TRADEMARK.md](TRADEMARK.md).

## Repository ownership

Develop processing transformations, worker integrations, SDKs and CLI tools here. The hosted application pins this repository as its core submodule.
