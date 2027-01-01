import { createHash } from "node:crypto";
import type { RagSearchResultDto } from "../rag/dto.js";
import type { RagCapabilities } from "../rag/capabilities.js";
import { fuseRetrievals } from "../rag/fusion.js";
import { RagSource } from "../rag/rag-source.js";
import type { RagSimilarity } from "../rag/retrieval-policy.js";
import type {
  RagDeleteOptions,
  RagEmptyOptions,
  RagIndexOptions,
  RagIndexReport,
  RagRetrieval,
  RagRetrieveOptions,
} from "../rag/types.js";
import { usd } from "../units/index.js";
import { TestSetupError } from "./errors.js";

/**
 * A hybrid knowledge base in memory, for tests (#1551): words (a term-overlap ranking) and vectors (cosine, dot or
 * l2 over what `index` embedded through `embedDocuments`), fused natively with the core's `fuseRetrievals` — `$0`
 * with `mockEmbeddings(model, deterministicHashVector(n))`. Every passage is keyed by its scope (`tenantId` and
 * `scopeId`, compared as given), one chunk per document, id `${source}#0`; an unchanged document is never embedded
 * again. It passes `ragSourceContract`.
 *
 * `@Rag({ …, retrieval: { mode: "hybrid", dense: { embeddingModel: "m", dimensions: 8 } } }) class Docs extends
 * InMemoryVectorRagSource {}`, filled with `docs.put({ tenantId, scopeId }, [{ source, text }])` then indexed.
 */

/** A document as `put` takes it. */
export interface InMemoryRagDocument {
  readonly source: string;
  readonly text: string;
}

/** One indexed chunk: its document, its text's hash and its vector (none when nothing embedded it). */
interface Chunk {
  readonly source: string;
  readonly text: string;
  readonly hash: string;
  readonly vector?: Float32Array;
}

/** The key of a scope: the pair, never a concatenation (a JSON array keeps its parts apart). */
const keyOf = ({
  tenantId,
  scopeId,
}: {
  readonly tenantId?: string;
  readonly scopeId?: string;
}): string => JSON.stringify([tenantId ?? null, scopeId ?? null]);

const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex");

/** A text's distinct words of two letters or more, folded to lower case. */
const termsOf = (text: string): ReadonlySet<string> =>
  new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((term) => term.length >= 2));

/** How close two vectors are, higher is closer: cosine, dot, or the negated euclidean distance. */
function closeness(a: Float32Array, b: Float32Array, similarity: RagSimilarity): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  let distance = 0;
  for (let at = 0; at < Math.min(a.length, b.length); at += 1) {
    const x = a[at] ?? 0;
    const y = b[at] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
    distance += (x - y) ** 2;
  }
  if (similarity === "dot") return dot;
  if (similarity === "l2") return -Math.sqrt(distance);
  const norms = Math.sqrt(normA) * Math.sqrt(normB);
  return norms === 0 ? 0 : dot / norms;
}

/** The result of a chunk, with its score and its stable id. */
const resultOf = (chunk: Chunk, score: number): RagSearchResultDto => ({
  id: `${chunk.source}#0`,
  source: chunk.source,
  text: chunk.text,
  score,
});

/** Best first, then by id: the same order on every run. */
const byScore = (a: RagSearchResultDto, b: RagSearchResultDto): number =>
  (b.score ?? 0) - (a.score ?? 0) || ((a.id ?? "") < (b.id ?? "") ? -1 : 1);

/** The vectors of the changed documents by source, in one call; none without `embedDocuments` or a change. */
async function vectorsOf(
  changed: readonly InMemoryRagDocument[],
  embedDocuments: RagIndexOptions["embedDocuments"],
): Promise<ReadonlyMap<string, Float32Array>> {
  if (embedDocuments === undefined || changed.length === 0) return new Map();
  const { vectors } = await embedDocuments(changed.map(({ text }) => text));
  if (vectors.length !== changed.length)
    throw new TestSetupError({
      message: `InMemoryVectorRagSource: ${String(vectors.length)} vectors for ${String(changed.length)} documents`,
    });
  return new Map(changed.map(({ source }, at) => [source, vectors[at] ?? new Float32Array()]));
}

export class InMemoryVectorRagSource extends RagSource {
  /** Words, any vectors, and both fusions in one call. */
  static readonly capabilities: RagCapabilities = {
    lexical: ["bm25", "full-text"],
    dense: { similarities: ["cosine", "dot", "l2"] },
    nativeFusion: ["rrf", "weighted"],
    metadataFilter: false,
  };

  /** What `put` gave each scope, to be indexed. */
  private readonly given = new Map<string, readonly InMemoryRagDocument[]>();
  /** Each scope's indexed chunks, by source. */
  private readonly indexed = new Map<string, Map<string, Chunk>>();

  /** Makes `documents` the whole of a scope's documents (`{}` for a shared corpus); `index` builds them. */
  put(
    scope: { readonly tenantId?: string; readonly scopeId?: string },
    documents: readonly InMemoryRagDocument[],
  ): void {
    this.given.set(keyOf(scope), [...documents]);
  }

  /** Brings the scope's index up to its documents: changed ones embedded (one call), gone ones removed. */
  protected override async index(options: RagIndexOptions): Promise<RagIndexReport> {
    const { signal, embedDocuments } = options;
    signal.throwIfAborted();
    const key = keyOf(options);
    const documents = this.given.get(key) ?? [];
    const known = this.indexed.get(key) ?? new Map<string, Chunk>();
    const changed = documents.filter(
      ({ source, text }) => known.get(source)?.hash !== hashOf(text),
    );
    const vectors = await vectorsOf(changed, embedDocuments);
    signal.throwIfAborted();
    const next = new Map<string, Chunk>();
    for (const { source, text } of documents) {
      const vector = vectors.get(source) ?? known.get(source)?.vector;
      next.set(source, {
        source,
        text,
        hash: hashOf(text),
        ...(vector === undefined ? {} : { vector }),
      });
    }
    this.indexed.set(key, next);
    return {
      documents: documents.length,
      chunks: next.size,
      skipped: documents.length - changed.length,
      costUsd: usd(0),
    };
  }

  /** The scope's passages by the policy: words, vectors, or both fused. */
  protected override retrieve(query: string, options: RagRetrieveOptions): Promise<RagRetrieval> {
    options.signal.throwIfAborted();
    const chunks = [...(this.indexed.get(keyOf(options))?.values() ?? [])];
    const policy = options.retrieval;
    const topK = options.topK;
    if (policy === undefined || policy.mode === "lexical")
      return Promise.resolve({ results: this.lexical(chunks, query, topK), costUsd: usd(0) });
    const vector = options.queryVector;
    if (vector === undefined)
      return Promise.reject(
        new TestSetupError({
          message: "InMemoryVectorRagSource: a dense retrieval without the query's vector",
        }),
      );
    if (policy.mode === "dense")
      return Promise.resolve({
        results: this.dense(chunks, vector, policy.dense.similarity, topK),
        costUsd: usd(0),
      });
    const perArm = Math.max(policy.candidatesPerArm, topK);
    const results = fuseRetrievals(
      {
        lexical: this.lexical(chunks, query, perArm),
        dense: this.dense(chunks, vector, policy.dense.similarity, perArm),
      },
      policy.fusion,
      topK,
    );
    return Promise.resolve({ results, costUsd: usd(0) });
  }

  /** Whether the scope has nothing indexed; for a retrieval by meaning, nothing with a vector. */
  protected override isEmpty(options: RagEmptyOptions): boolean {
    options.signal.throwIfAborted();
    const chunks = [...(this.indexed.get(keyOf(options))?.values() ?? [])];
    const mode = options.retrieval?.mode ?? "lexical";
    return !chunks.some((chunk) => mode === "lexical" || chunk.vector !== undefined);
  }

  /** Erases one scope of a tenant, or every scope of it; never the shared corpus. */
  protected override deleteScope({ tenantId, scopeId }: RagDeleteOptions): Promise<number> {
    let deleted = 0;
    for (const store of [this.indexed, this.given] as const)
      for (const key of [...store.keys()]) {
        const [tenant, scope] = JSON.parse(key) as [string | null, string | null];
        if (tenant !== tenantId || (scopeId !== undefined && scope !== scopeId)) continue;
        if (store === this.indexed) deleted += this.indexed.get(key)?.size ?? 0;
        store.delete(key);
      }
    return Promise.resolve(deleted);
  }

  private lexical(chunks: readonly Chunk[], query: string, topK: number): RagSearchResultDto[] {
    const terms = termsOf(query);
    return chunks
      .map((chunk) => {
        const words = termsOf(chunk.text);
        return resultOf(chunk, [...terms].filter((term) => words.has(term)).length);
      })
      .filter((result) => (result.score ?? 0) > 0)
      .sort(byScore)
      .slice(0, topK);
  }

  private dense(
    chunks: readonly Chunk[],
    vector: Float32Array,
    similarity: RagSimilarity,
    topK: number,
  ): RagSearchResultDto[] {
    return chunks
      .flatMap((chunk) =>
        chunk.vector === undefined
          ? []
          : [resultOf(chunk, closeness(vector, chunk.vector, similarity))],
      )
      .sort(byScore)
      .slice(0, topK);
  }
}
