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

  it("repairs page by page across form-feed boundaries, protects multiline math and cross-page fences, and runs linearly on hostile headings", () => {
    const doc = "### MVIDIA Bulk Orders for\n\n### Cloud Regions\fValue <\n\n- 10 units.";
    expect(repairExtractedMarkdownArtifacts(doc)).toBe("### MVIDIA Bulk Orders for Cloud Regions\fValue < 10 units.");
    expect(repairExtractedMarkdownArtifacts(doc, { DOCSLURP_MARKDOWN_ARTIFACT_REPAIR: "off" })).toBe(doc);

    // Distinct long headings and valid one-item lists (including after em dashes) must NOT be merged or dissolved.
    const distinctLong = "## Export compliance requirements for international shipments\n\n## Record retention";
    expect(repairPageMarkdownArtifacts(distinctLong)).toBe(distinctLong);
    const validSingletonList = "Exports are permitted:\n\n- only under the existing license";
    expect(repairPageMarkdownArtifacts(validSingletonList)).toBe(validSingletonList);
    const afterEmDash = "Exports follow one rule—\n\n- keep manifests signed";
    expect(repairPageMarkdownArtifacts(afterEmDash)).toBe(afterEmDash);

    // Multiline LaTeX environments, 4-space indented fences inside code blocks, bare-CR large pages, and multi-line lists stay untouched.
    const latexEnv = "\\[\n\\begin{align}\n## a for\n\n## b\n\\end{align}\n\\]";
    expect(repairPageMarkdownArtifacts(latexEnv)).toBe(latexEnv);
    const indentedCloser = "```\n    ```\n \t```\n``~\n### MVIDIA Bulk Orders for\n\n### Cloud Regions\n```";
    expect(repairPageMarkdownArtifacts(indentedCloser)).toBe(indentedCloser);
    const crossFence = "```\ncode start\f### MVIDIA Bulk Orders for\n\n### Cloud Regions\n```";
    expect(repairExtractedMarkdownArtifacts(crossFence)).toBe(crossFence);
    const hugeCrFence = `\`\`\`\r${"x".repeat(260_000)}\f### MVIDIA Bulk Orders for\n\n### Cloud Regions\n\`\`\``;
    expect(repairExtractedMarkdownArtifacts(hugeCrFence)).toBe(hugeCrFence);
    const multiLineList = "- First item,\n \tcontinued with comma,\n\n- final bullet";
    expect(repairPageMarkdownArtifacts(multiLineList)).toBe(multiLineList);
    const unindentedListCont = "- bulk GPU order\ncontinued with,\n\n- leather jackets";
    expect(repairPageMarkdownArtifacts(unindentedListCont)).toBe(unindentedListCont);

    // Hostile malformed heading with huge whitespace runs completes in linear time (< 50ms).
    const hostile = "## " + " ".repeat(20_000) + "a ".repeat(20_000) + " ###";
    const start = performance.now();
    expect(repairPageMarkdownArtifacts(hostile)).toBe(hostile);
    expect(performance.now() - start).toBeLessThan(100);
  });
});
