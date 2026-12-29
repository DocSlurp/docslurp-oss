import { describe, expect, it } from "vitest";
import { repairExtractedMarkdownArtifacts, repairPageMarkdownArtifacts } from "./markdown-artifact-repair.js";

describe("markdown-artifact-repair", () => {
  it("merges consecutive same-level split heading continuations while keeping distinct headings separate", () => {
    const split = "### MVIDIA Export Controls for\n\n### Cloud GPU Shipments\n\nBody text.";
    expect(repairPageMarkdownArtifacts(split)).toBe("### MVIDIA Export Controls for Cloud GPU Shipments\n\nBody text.");

    const lowercase = "## Thermal Envelope of Leather Jackets\n\n## under Sustained Load";
    expect(repairPageMarkdownArtifacts(lowercase)).toBe("## Thermal Envelope of Leather Jackets under Sustained Load");

    const distinct = "### 1. Export Scope\n\n### 2. Cloud Policy\n\nBody.";
    expect(repairPageMarkdownArtifacts(distinct)).toBe(distinct);

    const shortDistinct = "## Summary\n\n## Methods";
    expect(repairPageMarkdownArtifacts(shortDistinct)).toBe(shortDistinct);

    const differentLevels = "# MVIDIA Manual\n\n## Export Controls";
    expect(repairPageMarkdownArtifacts(differentLevels)).toBe(differentLevels);
  });

  it("rejoins singleton mid-sentence spurious bullets while preserving genuine bullet lists", () => {
    const opBreak = "Shipments stayed below threshold (p <\n\n- 0.001) across all warehouses.";
    expect(repairPageMarkdownArtifacts(opBreak)).toBe("Shipments stayed below threshold (p < 0.001) across all warehouses.");

    const rangeBreak = "See manifest entries 138-\n\n- 241 for leather jackets.";
    expect(repairPageMarkdownArtifacts(rangeBreak)).toBe("See manifest entries 138-241 for leather jackets.");

    const realList = "Export destinations:\n\n- Cloud\n\n- On-Prem";
    expect(repairPageMarkdownArtifacts(realList)).toBe(realList);

    const afterSentence = "Check the shipping rules.\n\n- Keep manifests signed.";
    expect(repairPageMarkdownArtifacts(afterSentence)).toBe(afterSentence);
  });

  it("collapses long decorative underscore/dash rules while preserving Setext headings and code fences", () => {
    const underscored = "MVIDIA Export Compliance Summary.\n\n" + "_".repeat(93);
    expect(repairPageMarkdownArtifacts(underscored)).toBe("MVIDIA Export Compliance Summary.\n\n---");

    const setext = "MVIDIA Export Handbook\n======================";
    expect(repairPageMarkdownArtifacts(setext)).toBe(setext);

    const fenced = "```\n" + "_".repeat(40) + "\n```";
    expect(repairPageMarkdownArtifacts(fenced)).toBe(fenced);
  });

  it("repairs page by page across form-feed boundaries", () => {
    const doc = "### MVIDIA Bulk Orders for\n\n### Cloud Regions\fValue <\n\n- 10 units.";
    expect(repairExtractedMarkdownArtifacts(doc)).toBe("### MVIDIA Bulk Orders for Cloud Regions\fValue < 10 units.");
  });
});
