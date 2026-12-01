import type { BBox } from "@docslurp/shared";

import { readVisionRegionTable, type VisionRegionTable } from "../pipeline/vision-tables-vm.js";
import type { CommandRunner } from "../tools/runner.js";
import type { ExecutorDeps, RasterRef } from "./executors/types.js";

export interface RasterTableRegion {
  /** One-based document page. */
  pageNumber: number;
  /** Bounds in points from the top left of the displayed page. */
  bbox: BBox;
}

const TABLE_PROMPT = "Transcribe the visible table as a single HTML table. Use thead for header rows and th for header cells, including row headers. Preserve merged cells with rowspan and colspan. Emit an empty cell for each visible blank, and do not emit cells for slots covered by a span. Copy cell text as shown. Output only the table, without a caption, surrounding prose, or a code fence. If there is no table, return an empty response.";

interface RasterTableReader extends Pick<ExecutorDeps, "withRaster" | "withCrop"> {
  runner: Pick<CommandRunner, "run">;
  /** The existing guarded vision reader owns model selection, privacy, budget and usage recording. */
  readCrop(request: {
    crop: RasterRef;
    pageNumber: number;
    prompt: string;
    signal?: AbortSignal;
  }): Promise<string>;
}

/** Read one identified region. Routing and placement in page prose belong to the caller. */
export async function reconstructRasterTable(
  region: RasterTableRegion,
  reader: RasterTableReader,
  signal?: AbortSignal,
): Promise<VisionRegionTable | null> {
  signal?.throwIfAborted();
  const { pageNumber, bbox } = region;
  if (!Number.isSafeInteger(pageNumber) || pageNumber < 1 ||
      ![bbox.x, bbox.y, bbox.width, bbox.height, bbox.x + bbox.width, bbox.y + bbox.height].every(Number.isFinite) ||
      bbox.x < 0 || bbox.y < 0 || bbox.width <= 0 || bbox.height <= 0) return null;

  return reader.withRaster(pageNumber, async (raster) =>
    reader.withCrop(raster, bbox, async (crop) => {
      signal?.throwIfAborted();
      const transcription = await reader.readCrop({ crop, pageNumber, prompt: TABLE_PROMPT, signal });
      return readVisionRegionTable(transcription, reader.runner, signal);
    }),
  );
}
