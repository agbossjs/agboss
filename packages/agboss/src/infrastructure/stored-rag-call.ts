import { z } from "zod";
import { RagCallMode, type RagCallRecord } from "../flow/runtime/rag-calls.js";
import type { RagSearchResultDto } from "../rag/dto.js";
import type { RagSearchIdentity } from "../rag/search-identity.js";
import { RagScope } from "../rag/types.js";

/** A search of a knowledge base as an execution's record stored it. */

const text = z.string();
const count = z.number();

/** One passage a search found (#887): its text, source and score, and what its source knows of it. */
const StoredRagResult: z.ZodType<RagSearchResultDto> = z.object({
  text,
  source: text,
  score: count.optional(),
  id: text.optional(),
  title: text.optional(),
  url: text.optional(),
  metadata: z.record(text, z.union([text, count, z.boolean(), z.null()])).optional(),
});

/** What a kept search asked besides its query (#1477); a record of 0.1.3 has none. */
const StoredRagSearch: z.ZodType<RagSearchIdentity | undefined> = z
  .object({
    topK: count,
    scope: z.enum(RagScope),
    scopeId: text.optional(),
    filter: text.optional(),
  })
  .optional();

/** One search of a knowledge base (#887). */
export const StoredRagCall: z.ZodType<RagCallRecord> = z.object({
  rag: text,
  query: text,
  results: z.array(StoredRagResult),
  mode: z.enum(RagCallMode),
  agent: text,
  callId: text.optional(),
  turnIndex: count,
  search: StoredRagSearch,
});
