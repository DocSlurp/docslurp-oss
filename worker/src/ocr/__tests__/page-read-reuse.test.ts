import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { autoScanPageReadReuseEnabled } from "../page-reader-mode.js";
import { loadPageRead, pageReadReuseKey, savePageRead, type PageReadBinding, type PageReadReuseStorage } from "../page-read-reuse.js";

class MemoryStore implements PageReadReuseStorage {
  readonly objects = new Map<string, Buffer>();
  async getBytes(key: string): Promise<Buffer> {
    const bytes = this.objects.get(key);
    if (!bytes) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
    return bytes;
  }
  async putBytes(key: string, data: Uint8Array): Promise<void> {
    this.objects.set(key, Buffer.from(data));
  }
}

const ORG_A = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const ORG_B = "11111111-2222-4333-8444-555555555555";
const IMAGE = "a".repeat(64);
const docA = { id: "doc-a", userId: "user-a", runId: "run-a" };
const bindingA: PageReadBinding = { orgId: ORG_A, runId: "run-a", documentId: "doc-a", reader: "test-reader", model: "test-model", tables: "ocr", pageNumber: 3, imageSha256: IMAGE };

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe("auto scan page read reuse", () => {
  it("is on by default and refuses other values", () => {
    expect(autoScanPageReadReuseEnabled({})).toBe(true);
    expect(autoScanPageReadReuseEnabled({ DOCSLURP_AUTO_SCAN_PAGE_READER_REUSE: "off" })).toBe(false);
    expect(() => autoScanPageReadReuseEnabled({ DOCSLURP_AUTO_SCAN_PAGE_READER_REUSE: "yes" })).toThrow(/on or off/);
  });

  it("keys a record under the run's artifact root, the organization, the document and the reading", () => {
    const key = pageReadReuseKey(docA, bindingA);
    expect(key).toMatch(new RegExp(`^user-a/run-a/page-reads/${ORG_A}/doc-a/[0-9a-f]{32}/page-3-${IMAGE}\\.json$`));
    const extract = { ...docA, artifactRoot: `extracts/${ORG_A}/ext_1` };
    expect(pageReadReuseKey(extract, bindingA)).toBe(key.replace("user-a/run-a/", `extracts/${ORG_A}/ext_1/`));
    // A provider id or model name never shapes the path: it is hashed into the reading segment.
    expect(pageReadReuseKey(docA, { ...bindingA, reader: "vendor.reader/../x", model: "m:1" })).toMatch(/\/doc-a\/[0-9a-f]{32}\/page-3-/);
  });

  it("refuses a binding without an explicit scope or naming another document", () => {
    for (const bad of [{ orgId: "" }, { runId: "../run-b" }, { documentId: "doc/a" }, { pageNumber: 0 }, { imageSha256: "abc" }, { reader: "" }, { model: "" }, { tables: "all" }]) {
      expect(() => pageReadReuseKey(docA, { ...bindingA, ...bad } as PageReadBinding), JSON.stringify(bad)).toThrow(/explicit organization/);
    }
    expect(() => pageReadReuseKey(docA, { ...bindingA, documentId: "doc-b" })).toThrow(/another document/);
  });

  it("returns a kept read and a set-aside decision to the same run, document, page and render", async () => {
    const store = new MemoryStore();
    expect(await loadPageRead(store, docA, bindingA, "[test]")).toBeNull();
    await savePageRead(store, docA, bindingA, { outcome: "kept", text: "Read text" }, "[test]");
    expect(await loadPageRead(store, docA, bindingA, "[test]")).toEqual({ outcome: "kept", text: "Read text" });
    const page4 = { ...bindingA, pageNumber: 4 };
    await savePageRead(store, docA, page4, { outcome: "set-aside", reason: "table" }, "[test]");
    expect(await loadPageRead(store, docA, page4, "[test]")).toEqual({ outcome: "set-aside", reason: "table" });
  });

  it("never reuses a read for another organization, run, document, page, reading (reader, model, tables rule) or render, even with the same bytes", async () => {
    const store = new MemoryStore();
    await savePageRead(store, docA, bindingA, { outcome: "kept", text: "Organization A's text" }, "[test]");
    const docB = { id: "doc-b", userId: "user-b", runId: "run-b" };
    const others: Array<[typeof docA, PageReadBinding]> = [
      [docB, { ...bindingA, orgId: ORG_B, runId: "run-b", documentId: "doc-b" }],
      [{ ...docA, runId: "run-a2" }, { ...bindingA, runId: "run-a2" }],
      [{ ...docA, id: "doc-a2" }, { ...bindingA, documentId: "doc-a2" }],
      [docA, { ...bindingA, orgId: ORG_B }],
      [docA, { ...bindingA, pageNumber: 4 }],
      [docA, { ...bindingA, reader: "another-reader" }],
      [docA, { ...bindingA, model: "another-model" }],
      [docA, { ...bindingA, tables: "reader" }],
      [docA, { ...bindingA, imageSha256: "b".repeat(64) }],
    ];
    for (const [document, binding] of others) {
      expect(await loadPageRead(store, document, binding, "[test]"), JSON.stringify(binding)).toBeNull();
    }
  });

  it("refuses a record copied under another tenant's key (a content-hash match is not ownership)", async () => {
    const store = new MemoryStore();
    await savePageRead(store, docA, bindingA, { outcome: "kept", text: "Organization A's text" }, "[test]");
    const docB = { id: "doc-a", userId: "user-b", runId: "run-b" };
    const bindingB: PageReadBinding = { ...bindingA, orgId: ORG_B, runId: "run-b" };
    // Organization B's run reads the same document id and the same bytes: A's record placed at B's key is still refused.
    store.objects.set(pageReadReuseKey(docB, bindingB), store.objects.get(pageReadReuseKey(docA, bindingA))!);
    expect(await loadPageRead(store, docB, bindingB, "[test]")).toBeNull();
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/reuse record refused/), expect.stringContaining('"message":'));
  });

  it("refuses a tampered or malformed record and reads the page again", async () => {
    const store = new MemoryStore();
    await savePageRead(store, docA, bindingA, { outcome: "kept", text: "Read text" }, "[test]");
    const key = pageReadReuseKey(docA, bindingA);
    const envelope = JSON.parse(store.objects.get(key)!.toString("utf8"));
    store.objects.set(key, Buffer.from(JSON.stringify({ ...envelope, payload: JSON.stringify({ outcome: "kept", text: "Other text" }) })));
    expect(await loadPageRead(store, docA, bindingA, "[test]")).toBeNull();
    store.objects.set(key, Buffer.from("not json"));
    expect(await loadPageRead(store, docA, bindingA, "[test]")).toBeNull();
  });

  it("treats a failed lookup or write as no record", async () => {
    const broken: PageReadReuseStorage = {
      getBytes: async () => { throw Object.assign(new Error("slow down"), { $metadata: { httpStatusCode: 503 } }); },
      putBytes: async () => { throw new Error("write refused"); },
    };
    expect(await loadPageRead(broken, docA, bindingA, "[test]")).toBeNull();
    await expect(savePageRead(broken, docA, bindingA, { outcome: "kept", text: "x" }, "[test]")).resolves.toBeUndefined();
  });
});
