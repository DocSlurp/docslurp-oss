import { z } from "zod";

/**
 * Rows of the per-project `kg_search` LanceDB table (vector-namespace.ts): one row per knowledge-graph entity
 * (`kg_nodes`) and one per community (`kg_communities`), holding the text keyword search matches against (entity
 * names and aliases, community labels and summaries). The table has no vector column and no document column: it is
 * a lexical index of the project's graph, and Postgres stays the source of truth for everything else.
 */

export const KG_SEARCH_KINDS = ["node", "community"] as const;
export type KgSearchKind = (typeof KG_SEARCH_KINDS)[number];

/** Entity ids are quoted into LanceDB filters, so only this alphabet is accepted (UUIDs and the ids tests use). */
export const kgSearchEntityIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);

/** Longest `text` a row carries: names and summaries are retrieval hints, not the record. */
export const KG_SEARCH_TEXT_MAX_CHARS = 8_000;
/** Aliases beyond this many are left out of a node's text. */
export const KG_SEARCH_MAX_ALIASES = 64;

/** The row id of an entity: `node:<id>` or `community:<id>`. Throws on an id that is unsafe to quote in a filter. */
export function kgSearchRowId(kind: KgSearchKind, entityId: string): string {
  if (!(KG_SEARCH_KINDS as readonly string[]).includes(kind)) throw new Error("Unknown knowledge-graph search row kind");
  if (!kgSearchEntityIdSchema.safeParse(entityId).success) throw new Error("Unsafe knowledge-graph entity id");
  return `${kind}:${entityId}`;
}

export const kgSearchRowSchema = z.object({
  id: z.string().min(1).max(220).regex(/^(node|community):[A-Za-z0-9_-]+$/),
  kind: z.enum(KG_SEARCH_KINDS),
  entityId: kgSearchEntityIdSchema,
  projectId: z.string().min(1).max(200),
  /** `""` when the entity was written by no run (project rebuild jobs). */
  runId: z.string().max(200),
  text: z.string().min(1).max(KG_SEARCH_TEXT_MAX_CHARS),
  /** Node `mention_count`, community `member_count`. */
  mentionCount: z.number().int().nonnegative(),
  /** Node `source_document_count`; 0 for a community. */
  sourceDocumentCount: z.number().int().nonnegative(),
}).strict().superRefine((row, ctx) => {
  if (row.id !== `${row.kind}:${row.entityId}`) ctx.addIssue({ code: "custom", path: ["id"], message: "id must be <kind>:<entityId>" });
});
export type KgSearchRow = z.infer<typeof kgSearchRowSchema>;

/** Column order of the table (the row shape above). */
export const KG_SEARCH_ROW_COLUMNS = [
  "id", "kind", "entityId", "projectId", "runId", "text", "mentionCount", "sourceDocumentCount",
] as const satisfies ReadonlyArray<keyof KgSearchRow>;

function collapse(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** `canonicalName` then each distinct alias, space-joined. */
export function kgNodeSearchText(canonicalName: string, aliases: unknown): string {
  const names = [canonicalName, ...(Array.isArray(aliases) ? aliases : [])]
    .filter((name): name is string => typeof name === "string")
    .map(collapse)
    .filter(Boolean);
  const distinct = [...new Set(names)].slice(0, 1 + KG_SEARCH_MAX_ALIASES);
  return distinct.join(" ").slice(0, KG_SEARCH_TEXT_MAX_CHARS);
}

/** A community's label and summary, space-joined. */
export function kgCommunitySearchText(label: string, summary: string | null | undefined): string {
  return [label, summary].filter((part): part is string => typeof part === "string").map(collapse).filter(Boolean)
    .join(" ").slice(0, KG_SEARCH_TEXT_MAX_CHARS);
}

/** The `kg_search` row of one entity; null when it has no text to match (it is then not indexed). */
export function kgNodeSearchRow(node: {
  id: string;
  projectId: string;
  runId: string | null;
  canonicalName: string;
  aliases: unknown;
  mentionCount: number;
  sourceDocumentCount: number;
}): KgSearchRow | null {
  const text = kgNodeSearchText(node.canonicalName, node.aliases);
  if (!text) return null;
  return kgSearchRowSchema.parse({
    id: kgSearchRowId("node", node.id),
    kind: "node",
    entityId: node.id,
    projectId: node.projectId,
    runId: node.runId ?? "",
    text,
    mentionCount: Math.max(0, Math.trunc(node.mentionCount) || 0),
    sourceDocumentCount: Math.max(0, Math.trunc(node.sourceDocumentCount) || 0),
  });
}

/** The `kg_search` row of one community; null when it has no text to match. */
export function kgCommunitySearchRow(community: {
  id: string;
  projectId: string;
  runId: string | null;
  label: string;
  summary: string | null;
  memberCount: number;
}): KgSearchRow | null {
  const text = kgCommunitySearchText(community.label, community.summary);
  if (!text) return null;
  return kgSearchRowSchema.parse({
    id: kgSearchRowId("community", community.id),
    kind: "community",
    entityId: community.id,
    projectId: community.projectId,
    runId: community.runId ?? "",
    text,
    mentionCount: Math.max(0, Math.trunc(community.memberCount) || 0),
    sourceDocumentCount: 0,
  });
}
