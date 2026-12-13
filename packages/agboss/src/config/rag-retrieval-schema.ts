import { z } from "zod";

/** The two weights of a fusion (#1551). */
const RagFusionWeightsSchema = z.object({ lexical: z.number(), dense: z.number() });

/** A knowledge base's resolved retrieval as its config entry says it (#1551). */
export const RagRetrievalSettingSchema = z.object({
  mode: z.enum(["lexical", "dense", "hybrid"]),
  lexical: z
    .object({ kind: z.enum(["bm25", "full-text"]).optional(), language: z.string() })
    .optional(),
  dense: z
    .object({
      embeddingModel: z.string(),
      dimensions: z.number().int().positive().optional(),
      similarity: z.enum(["cosine", "dot", "l2"]),
    })
    .optional(),
  fusion: z
    .object({
      strategy: z.enum(["rrf", "weighted"]),
      k: z.number().int().positive().optional(),
      weights: RagFusionWeightsSchema,
      normalization: z.enum(["min-max", "rank"]).optional(),
    })
    .optional(),
  candidatesPerArm: z.number().int().positive().optional(),
});
