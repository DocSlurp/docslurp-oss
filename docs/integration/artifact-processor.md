# Run an artifact pipeline without the API

The TypeScript binding `@docslurp/worker/processor` runs the same artifact graph used
by the worker's local PDF graph. The binding takes installed adapters and a
document's prepared artifact references. It returns the graph result and has no
server, database, or queue startup.

```ts
import { createArtifactProcessor } from "@docslurp/worker/processor";

const processor = createArtifactProcessor(adapters);
const manifest = await processor.execute({
  sourceDocumentId,
  initial: [sourceArtifact],
  target: ["document/markdown"],
}, signal);
```

Run `pnpm --filter @docslurp/worker build` from the repo root to build the binding
and executable. The built-in selectable-text PDF recipe uses the Modal parser
VM and the standard Modal client credentials. Point it at an approved, digest-pinned parser
image with `DOCSLURP_MODAL_IMAGE` and `DOCSLURP_MODAL_IMAGE_DIGEST`. It does not require an
app account, a database or Temporal.

A release build defaults the image to the `worker-full` image of its own version
(`DOCSLURP_VERSION`). A source build has no such version, so set `DOCSLURP_MODAL_IMAGE` yourself:
a released `worker-full` tag, or an image you build from `worker/Dockerfile.full` and push to a
registry Modal can pull from. If the probe fails, the error carries the provider's detail
(credentials, image pull or network), so read it before changing anything else.
The recipe refuses every sandbox except Modal; there is no local-sandbox mode for it.

```sh
DOCSLURP_PARSER_SANDBOX=modal \
DOCSLURP_PROCESSOR_OUTPUT_DIR=./processed \
  node worker/dist/processor/cli.js input.pdf document/markdown page/chunks
```

Choose a fresh output directory. Request `page/markdown` or `page/chunks` for
larger PDFs and advance `DOCSLURP_PROCESSOR_FIRST_PAGE` in 64-page increments,
using a fresh destination for each window. Whole-document Markdown is limited
to 64 pages. The recipe reads the PDF text layer from files up to 128 MiB.
Page chunks are JSON arrays of text slices up to 2,000 Unicode code points. OCR, structured extraction
and embedding require additional adapters. The same recipe is available as
`@docslurp/worker/processor/pdf-reference` for TypeScript callers.

To use custom adapters, set `DOCSLURP_PROCESSOR_MODULE` to a trusted operator
module:

```sh
DOCSLURP_PROCESSOR_MODULE=/opt/docslurp/adapters.mjs \
  node worker/dist/processor/cli.js input.pdf document/markdown
```

The module exports `configure(env)`, which returns an adapter list and
`prepare(input, targets, signal)`. Use environment configuration to select
installed tool and model adapters. Preparation returns a request plus an
optional cleanup callback for staging. Keep configuration free of per-job resources.
If preparation fails, it owns cleanup of any partial staging. Adapters publish artifacts to
caller-owned destinations and send diagnostics to stderr. The CLI writes the
graph result as JSON to stdout after cleanup. Target references must remain
usable after cleanup. Initial and intermediate references describe provenance
and may point to staging that has been removed. The CLI returns nonzero on an unsuccessful graph or
execution failure.

The caller owns authorization, staging, and the lifetime of output artifacts.
The processing graph itself handles references only. An adapter that parses
untrusted content must use a credential-free VM or equivalent isolation. A
module path is operator configuration and grants code execution in the host.

Pass a file path or use `-` to stream PDF bytes from stdin. The PDF recipe also accepts a Node readable byte stream that supports destruction on cancellation through `prepareStream(input, targets, signal)`. Both forms stage the source incrementally under the same byte limit before opening the parser VM. Custom processor modules can implement the optional streaming method.

The public processing entry points are the TypeScript binding and CLI. A host owns HTTP, authorization, durable job status and retries. Invoke shared transformations inside the host’s existing page-range activities. Publish completed targets after durable writes and verify ownership of the active attempt before marking a job complete.

To invoke an individual transformation at an existing page-range retry boundary, import `readPdfTextLayer` from `@docslurp/worker/processor/pdf-text-layer` or `readWithOcr` from `@docslurp/worker/processor/ocr`. Supply the configured sandbox command runner and an inclusive page range for text or the requested one-based pages for OCR. Consume OCR artifacts before calling the returned `dispose()` in a finally block.
