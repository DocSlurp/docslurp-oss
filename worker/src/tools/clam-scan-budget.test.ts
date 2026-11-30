import { describe, expect, it } from "vitest";

import { countPdfPageNames, inspectQuarantineBytes, PDF_PAGE_NAME_COUNT_CAP } from "../lib/quarantine-bytes.js";
import { measuredPdfPageObjects } from "../lib/quarantine.js";
import { CLAM_SCAN_BUDGET, CLAM_SCAN_COMMAND_TIMEOUT_MS, CLAM_SCAN_LIMITS, clamdLimitLines, clamScanBudgetMs, clamScanCommandTimeoutMs, clamscanLimitArgs, normalizeClamScanBudgetMs } from "./clam-limits.js";
import { CommandRunner } from "./runner.js";

const MiB = 1024 * 1024;

/** A minimal PDF with `pages` page objects (the shape of the measured synthetic files). */
function syntheticPdf(pages: number): Buffer {
  const parts = ["%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 1 /Kids [] >> endobj\n"];
  for (let page = 0; page < pages; page += 1) parts.push(`${page + 3} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj\n`);
  parts.push("trailer << /Root 1 0 R >>\n%%EOF\n");
  return Buffer.from(parts.join(""), "latin1");
}

describe("page- and size-scaled malware scan budget (issue #842)", () => {
  it("scales with measured pages: 20,000 pages get more than the measured ~380 s, under the ceiling", () => {
    const small = clamScanBudgetMs({ bytes: 6 * MiB, pages: 1_000 });
    const big = clamScanBudgetMs({ bytes: 6 * MiB, pages: 20_000 });
    expect(small).toBe(CLAM_SCAN_BUDGET.floorMs);
    expect(clamScanBudgetMs({ bytes: 6 * MiB, pages: 12_000 })).toBe(60_000 + 12_000 * 25);
    expect(big).toBe(560_000);
    // Measured: 5,000 pages in 106 s with ~15 s signature load, ~18.2 ms a page.
    expect(big).toBeGreaterThan(15_000 + 20_000 * 18.2 * 1.4);
    expect(big).toBeLessThanOrEqual(CLAM_SCAN_BUDGET.ceilingMs);
  });

  it("scales with measured size", () => {
    expect(clamScanBudgetMs({ bytes: 1 * MiB })).toBe(CLAM_SCAN_BUDGET.floorMs);
    expect(clamScanBudgetMs({ bytes: 500 * MiB })).toBe(60_000 + 250_000);
    expect(clamScanBudgetMs({ bytes: 500 * MiB, pages: 10 })).toBe(310_000);
  });

  it("the ceiling holds however large the measured inputs", () => {
    expect(clamScanBudgetMs({ bytes: 2048 * MiB, pages: 10_000_000 })).toBe(CLAM_SCAN_BUDGET.ceilingMs);
    expect(clamScanBudgetMs({ pages: Number.MAX_SAFE_INTEGER })).toBe(CLAM_SCAN_BUDGET.ceilingMs);
    expect(normalizeClamScanBudgetMs(Number.POSITIVE_INFINITY)).toBe(CLAM_SCAN_BUDGET.floorMs);
    expect(normalizeClamScanBudgetMs(86_400_000)).toBe(CLAM_SCAN_BUDGET.ceilingMs);
    expect(CLAM_SCAN_COMMAND_TIMEOUT_MS).toBe(CLAM_SCAN_BUDGET.ceilingMs + 90_000);
    // Inside the parser VM's 900 s lifetime (DOCSLURP_MODAL_SESSION_TIMEOUT_SECONDS default) and the 30-minute stage activity.
    expect(CLAM_SCAN_COMMAND_TIMEOUT_MS).toBeLessThan(900_000);
  });

  it("absent or malformed measurements take the conservative floor (the pre-#842 300 s)", () => {
    for (const pages of [undefined, null, Number.NaN, -5, Number.POSITIVE_INFINITY, "20000" as unknown as number]) {
      expect(clamScanBudgetMs({ pages })).toBe(300_000);
    }
    expect(clamScanBudgetMs()).toBe(300_000);
    expect(normalizeClamScanBudgetMs(undefined)).toBe(300_000);
    expect(normalizeClamScanBudgetMs(-1)).toBe(300_000);
    expect(normalizeClamScanBudgetMs("600000")).toBe(300_000);
    expect(clamScanCommandTimeoutMs()).toBe(390_000);
  });

  it("the guest's page-object count is trusted only as a whole number within its cap", () => {
    expect(measuredPdfPageObjects({ encryptName: false, encryptConflict: false, pageObjects: 20_000 })).toBe(20_000);
    expect(measuredPdfPageObjects({ encryptName: false, encryptConflict: false })).toBeNull();
    expect(measuredPdfPageObjects(null)).toBeNull();
    for (const pageObjects of [1.5, -1, PDF_PAGE_NAME_COUNT_CAP + 1, Number.NaN, "20000"]) {
      expect(measuredPdfPageObjects({ encryptName: false, encryptConflict: false, pageObjects } as never)).toBeNull();
    }
  });

  it("counts page objects from the bytes, never /Pages, /PageLabels or the declared /Count", () => {
    const pdf = syntheticPdf(250);
    expect(countPdfPageNames(pdf)).toBe(250);
    expect(countPdfPageNames(Buffer.from("/Pages /PageLabels /PageMode /Page/Page\n/Page>>", "latin1"))).toBe(3);
    const inspection = inspectQuarantineBytes(pdf, "a.pdf", { maxArchiveEntries: 1000, maxArchiveDepth: 12, maxUncompressedBytes: 1e9, maxCompressionRatio: 1000 } as never);
    expect(inspection.pdf?.pageObjects).toBe(250);
  });

  it("clamscan gets the file's budget as its scan time limit; oversized budgets stop at the ceiling, with AlertExceedsMax kept", async () => {
    expect(clamscanLimitArgs()).toContain("--max-scantime=300000");
    expect(clamscanLimitArgs(560_000)).toContain("--max-scantime=560000");
    expect(clamscanLimitArgs(10 * 3_600_000)).toContain(`--max-scantime=${CLAM_SCAN_BUDGET.ceilingMs}`);
    expect(clamscanLimitArgs(560_000)).toContain("--alert-exceeds-max=yes");
    const plan = await new CommandRunner().clamScan("/tmp/upload.pdf", 560_000);
    expect(plan.args).toContain("--max-scantime=560000");
    expect(plan.timeoutMs).toBe(650_000);
  });

  it("the daemons are configured with the ceiling and AlertExceedsMax (clamd has no per-scan time limit)", () => {
    expect(clamdLimitLines()).toContain(`MaxScanTime ${CLAM_SCAN_BUDGET.ceilingMs}`);
    expect(clamdLimitLines()).toContain("AlertExceedsMax yes");
    expect(CLAM_SCAN_LIMITS.maxScanTimeMs).toBe(CLAM_SCAN_BUDGET.ceilingMs);
  });
});

describe("a guest page count above what the bytes could hold (council L1)", () => {
  it("is capped at bytes / 6, so a 1 KB file cannot claim a million pages", () => {
    expect(clamScanBudgetMs({ bytes: 1024, pages: 1_000_000 })).toBe(clamScanBudgetMs({ bytes: 1024, pages: 170 }));
    expect(clamScanBudgetMs({ bytes: 1024, pages: 1_000_000 })).toBe(CLAM_SCAN_BUDGET.floorMs);
  });
});
