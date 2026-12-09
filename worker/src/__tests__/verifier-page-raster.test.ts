import { describe, expect, it, vi } from "vitest";

import { verifierPageRaster, type ReadPageRaster } from "../stages/vision-extract.js";

/**
 * The routed verifier judges the raster the routed read sent (council round 2, A-r2 #5): a group on another vision route
 * (a different render variant) or an executor's 150 dpi raster is reused, and the project's model target is rendered only
 * for a page no read recorded.
 */
describe("verifierPageRaster", () => {
  const routedVariant: ReadPageRaster = { pageNumber: 3, artifactKey: "run/images/doc/v3-target1540-jpeg85-max3145728-min1024/page-3.jpg", mimeType: "image/jpeg" };
  const executorRaster: ReadPageRaster = { pageNumber: 5, artifactKey: "run/images/doc/v2-150dpi/page-5.png", mimeType: "image/png" };
  const reads = new Map([[3, routedVariant], [5, executorRaster]]);

  it("reuses the routed group's render variant and the executor's existing raster without rendering", async () => {
    const render = vi.fn(async () => ({ artifactKey: "run/images/doc/v3-target2048-jpeg85-max3145728-min1024/page-3.jpg" }));
    expect(await verifierPageRaster(reads, 3, render)).toBe(routedVariant);
    expect(await verifierPageRaster(reads, 5, render)).toBe(executorRaster);
    expect(render).not.toHaveBeenCalled();
  });

  it("renders the project's target only for a page no read recorded (an output served from the extraction cache)", async () => {
    const rendered = { artifactKey: "run/images/doc/v3-target2048-jpeg85-max3145728-min1024/page-9.jpg" };
    const render = vi.fn(async () => rendered);
    expect(await verifierPageRaster(reads, 9, render)).toBe(rendered);
    expect(render).toHaveBeenCalledTimes(1);
  });
});
