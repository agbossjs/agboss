import { DatabaseSync } from "node:sqlite";
import type { RagSearchResultDto } from "../../rag/dto.js";
import type { JsonPrimitive } from "../../infrastructure/fenced-effect.repository.js";
import { chunkMarkdown, ftsQuery } from "../../rag/sqlite-fts-chunks.js";
import { requireFts5 } from "../../rag/sqlite-fts-schema.js";
import type { RagStandIn } from "../../rag/loaded-read.js";
import { usd } from "../../units/index.js";
import { TestSetupError } from "../errors.js";

/** One document of a `testUnit(Rag, { documents })` knowledge base. */
export interface RagFixtureDocument {
  /** What a result's `id` is (and `RetrievalExpectation.requiredDocIds` names); every passage of the document has it. */
  readonly id?: string;
  /** Where it comes from: a result's `source`. */
  readonly source: string;
  /** Markdown; chunked and ranked as `SqliteFtsRagSource` does. */
  readonly text: string;
  readonly title?: string;
  readonly url?: string;
  readonly metadata?: Readonly<Record<string, JsonPrimitive>>;
  /** The tenant it belongs to; none, with no `scopeId` too: a `RagScope.Shared` document. */
  readonly tenantId?: string;
  /** Its scope's id within the tenant (an owner's); none: the tenant's own (`RagScope.Tenant`). */
  readonly scopeId?: string;
}

const MAX_CHUNK = 800;

const scopeKeyOf = (tenantId: string | undefined, scopeId: string | undefined): string =>
  JSON.stringify([tenantId ?? null, scopeId ?? null]);

/** A document's scope key: its own scope id, else its tenant's. */
const documentKey = ({ tenantId, scopeId }: RagFixtureDocument): string =>
  scopeKeyOf(tenantId, scopeId ?? tenantId);

/** A scope none of the documents belongs to is empty. */
const emptinessOf = (documents: readonly RagFixtureDocument[]): RagStandIn["isEmpty"] => {
  const loaded = new Set(documents.map(documentKey));
  return ({ tenantId, scopeId }) => Promise.resolve(!loaded.has(scopeKeyOf(tenantId, scopeId)));
};

/**
 * An in-memory SQLite FTS5 index of the documents (the same chunking, query and BM25 as
 * `SqliteFtsRagSource`), read by the scope key of each retrieval: the passages of that scope only. A scope with no
 * document of its own is empty, as an index never built is.
 */
export function fixtureStandInOf(documents: readonly RagFixtureDocument[]): RagStandIn {
  let db: DatabaseSync | undefined;
  const open = (): DatabaseSync => {
    if (db !== undefined) return db;
    const created = new DatabaseSync(":memory:");
    try {
      requireFts5(created);
    } catch (error) {
      created.close();
      throw error;
    }
    created.exec(
      "CREATE VIRTUAL TABLE chunks USING fts5(doc UNINDEXED, scope_key UNINDEXED, text)",
    );
    const insert = created.prepare("INSERT INTO chunks (doc, scope_key, text) VALUES (?, ?, ?)");
    documents.forEach((document, index) => {
      for (const chunk of chunkMarkdown(document.text, MAX_CHUNK))
        insert.run(index, documentKey(document), chunk);
    });
    db = created;
    return created;
  };
  const retrieve: RagStandIn["retrieve"] = (query, { topK, signal, tenantId, scopeId }) => {
    signal.throwIfAborted();
    const match = ftsQuery(query);
    if (match === undefined) return Promise.resolve({ results: [], costUsd: usd(0) });
    const rows = open()
      .prepare(
        "SELECT doc, text, bm25(chunks) AS rank FROM chunks WHERE chunks MATCH ? AND scope_key = ? ORDER BY rank LIMIT ?",
      )
      .all(match, scopeKeyOf(tenantId, scopeId), topK);
    const results = rows.map((row): RagSearchResultDto => {
      const { doc, text, rank } = row as { doc: number; text: string; rank: number };
      const document = documents[doc];
      if (document === undefined)
        throw new TestSetupError({ message: "testUnit documents: an index row has no document" });
      return {
        source: document.source,
        text,
        score: -rank,
        ...(document.id === undefined ? {} : { id: document.id }),
        ...(document.title === undefined ? {} : { title: document.title }),
        ...(document.url === undefined ? {} : { url: document.url }),
        ...(document.metadata === undefined ? {} : { metadata: document.metadata }),
      };
    });
    return Promise.resolve({ results, costUsd: usd(0) });
  };
  return { retrieve, isEmpty: emptinessOf(documents) };
}
