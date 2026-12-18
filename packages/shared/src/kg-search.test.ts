import { describe, expect, it } from "vitest";

import {
  KG_SEARCH_MAX_ALIASES,
  KG_SEARCH_TEXT_MAX_CHARS,
  kgCommunitySearchRow,
  kgNodeSearchRow,
  kgNodeSearchText,
  kgSearchRowId,
  kgSearchRowSchema,
  LANCEDB_KG_SEARCH_TABLE,
  LANCEDB_VECTOR_TABLES,
  VectorNamespaceManager,
} from "./index.js";

describe("the knowledge-graph search table's location", () => {
  it("is `kg` under the project root, beside (never inside) an embedding space", () => {
    const location = VectorNamespaceManager.getKnowledgeGraphLocation("/data/lance/", "org1", "proj1");
    expect(location).toEqual({ uri: "/data/lance/org1/proj1/kg", table: "kg_search" });
    expect(location.table).toBe(LANCEDB_KG_SEARCH_TABLE);
    expect(location.uri.startsWith(VectorNamespaceManager.getProjectRoot("/data/lance", "org1", "proj1") + "/")).toBe(true);
    const embedding = VectorNamespaceManager.getEmbeddingLocation("/data/lance", "org1", "proj1", "model/x", 4);
    expect(location.uri).not.toBe(embedding.uri);
    expect(location.uri).not.toContain("vectors-");
  });

  it("is not a vector table: nothing may ask for it as an embedding table", () => {
    expect((LANCEDB_VECTOR_TABLES as readonly string[]).includes(LANCEDB_KG_SEARCH_TABLE)).toBe(false);
    expect(() => VectorNamespaceManager.getEmbeddingLocation("/r", "o", "p", "m", 4, LANCEDB_KG_SEARCH_TABLE as never)).toThrow(/known table/);
  });

  it("refuses unsafe or empty ids", () => {
    for (const [org, project] of [["", "p"], ["o", ""], ["../o", "p"], ["o", "p/q"], ["o", "p\\q"], ["o o", "p"]] as const) {
      expect(() => VectorNamespaceManager.getKnowledgeGraphLocation("/r", org, project)).toThrow(/safe/);
    }
  });
});

describe("kg_search rows", () => {
  it("ids are `<kind>:<entityId>` and refuse anything unsafe to quote in a filter", () => {
    expect(kgSearchRowId("node", "abc-123_X")).toBe("node:abc-123_X");
    expect(kgSearchRowId("community", "c1")).toBe("community:c1");
    for (const bad of ["", "a'b", "a b", "a;b", "a\"b", "x".repeat(201), "a:b"]) expect(() => kgSearchRowId("node", bad)).toThrow();
    expect(() => kgSearchRowId("edge" as never, "a")).toThrow();
  });

  it("a node's text is its canonical name then each distinct alias", () => {
    expect(kgNodeSearchText("Müller GmbH", ["Mueller Group", "  Müller   GmbH ", "Mueller Group", 7, null])).toBe("Müller GmbH Mueller Group");
    expect(kgNodeSearchText("Acme", "not an array")).toBe("Acme");
    expect(kgNodeSearchText("Acme", Array.from({ length: 500 }, (_, index) => `alias${index}`)).split(" ")).toHaveLength(1 + KG_SEARCH_MAX_ALIASES);
    expect(kgNodeSearchText("A".repeat(20_000), [])).toHaveLength(KG_SEARCH_TEXT_MAX_CHARS);
  });

  it("builds the node row, with an empty run id when no run wrote it", () => {
    const row = kgNodeSearchRow({
      id: "n1", projectId: "w", runId: null, canonicalName: "Acme", aliases: ["Acme Corp"], mentionCount: 4, sourceDocumentCount: 2,
    });
    expect(row).toEqual({
      id: "node:n1", kind: "node", entityId: "n1", projectId: "w", runId: "", text: "Acme Acme Corp", mentionCount: 4, sourceDocumentCount: 2,
    });
    expect(kgSearchRowSchema.parse(row)).toEqual(row);
    expect(kgNodeSearchRow({ id: "n2", projectId: "w", runId: "r1", canonicalName: "  ", aliases: [], mentionCount: 1, sourceDocumentCount: 1 })).toBeNull();
  });

  it("builds the community row from its label and summary, with no source documents", () => {
    expect(kgCommunitySearchRow({ id: "c1", projectId: "w", runId: "r1", label: "Rail freight", summary: "Corridors between ports", memberCount: 7 })).toEqual({
      id: "community:c1", kind: "community", entityId: "c1", projectId: "w", runId: "r1",
      text: "Rail freight Corridors between ports", mentionCount: 7, sourceDocumentCount: 0,
    });
    expect(kgCommunitySearchRow({ id: "c2", projectId: "w", runId: null, label: "Only a label", summary: null, memberCount: 0 })?.text).toBe("Only a label");
    expect(kgCommunitySearchRow({ id: "c3", projectId: "w", runId: null, label: "", summary: "", memberCount: 0 })).toBeNull();
  });

  it("the schema rejects a row whose id does not match its kind and entity", () => {
    const row = { id: "node:n1", kind: "community", entityId: "n1", projectId: "w", runId: "", text: "x", mentionCount: 0, sourceDocumentCount: 0 };
    expect(kgSearchRowSchema.safeParse(row).success).toBe(false);
    expect(kgSearchRowSchema.safeParse({ ...row, kind: "node", extra: 1 }).success).toBe(false);
    expect(kgSearchRowSchema.safeParse({ ...row, kind: "node", mentionCount: -1 }).success).toBe(false);
  });
});
