import { readFile, stat, writeFile } from "node:fs/promises";
import { readVisionTablesBatch, VISION_TABLE_MAX_REGION_RESULT_BYTES } from "../dist/pipeline/vision-tables-guest.js";
const [input, output, mode] = process.argv.slice(2);
if ((await stat(input)).size > 32 * 1024 * 1024) throw new Error("vision table input exceeds limit");
const strictRegion = mode === "--strict-region";
const result = JSON.stringify(readVisionTablesBatch(JSON.parse(await readFile(input, "utf8")), strictRegion));
const maxResultBytes = strictRegion ? VISION_TABLE_MAX_REGION_RESULT_BYTES : 64 * 1024 * 1024;
if (Buffer.byteLength(result) > maxResultBytes) throw new Error("vision table result exceeds limit");
await writeFile(output, result, { mode: 0o600 });
