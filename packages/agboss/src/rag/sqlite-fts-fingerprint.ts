import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { hashOf } from "./sqlite-fts-key.js";
import { FTS_SCHEMA_VERSION } from "./sqlite-fts-schema.js";

const IndexedFileRow = z.object({ scope_id: z.string(), source: z.string(), hash: z.string() });

/**
 * The identity of what an index serves (#863): the digest of every indexed document's scope, source and hash, in code-unit
 * order, with the chunk length and the schema version — the passages a retrieval can answer with follow from exactly these.
 * An index not built yet is the digest of none.
 */
export function indexFingerprintOf(db: DatabaseSync, maxChunkLength: number): string {
  const files = db
    .prepare("SELECT scope_id, source, hash FROM files ORDER BY scope_id, source")
    .all()
    .map((row) => IndexedFileRow.parse(row));
  return hashOf(
    JSON.stringify([
      "agboss.sqlite-fts.v1",
      FTS_SCHEMA_VERSION,
      maxChunkLength,
      files.map((file) => [file.scope_id, file.source, file.hash]),
    ]),
  );
}
