import { readFile, stat, writeFile } from "node:fs/promises";
import { readVisionTablesBatch, visionTableShapesBatch, VISION_TABLE_MAX_REGION_RESULT_BYTES } from "../dist/pipeline/vision-tables-guest.js";
const [input, output, mode] = process.argv.slice(2);
if ((await stat(input)).size > 32 * 1024 * 1024) throw new Error("vision table input exceeds limit");
const strictRegion = mode === "--strict-region";
const pages = JSON.parse(await readFile(input, "utf8"));
// `--shape`: counts only (table escalation); the host never receives model text back from this mode.
const result = JSON.stringify(mode === "--shape" ? visionTableShapesBatch(pages) : readVisionTablesBatch(pages, strictRegion));
const maxResultBytes = strictRegion || mode === "--shape" ? VISION_TABLE_MAX_REGION_RESULT_BYTES : 64 * 1024 * 1024;
if (Buffer.byteLength(result) > maxResultBytes) throw new Error("vision table result exceeds limit");
await writeFile(output, result, { mode: 0o600 });
