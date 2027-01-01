/** A knowledge base that goes on over an index with no documents (`EmptyIndexPolicy.Continue`), as describe prints it. */
export const emptyIndexText = (onEmptyIndex: string | undefined): string =>
  onEmptyIndex === undefined ? "" : `, on empty index ${onEmptyIndex}`;

/** A knowledge base's embedding model as describe prints it (#1519). */
export const embeddingText = (
  embedding:
    | { readonly model: string; readonly dimensions?: number; readonly provider?: string }
    | undefined,
): string =>
  embedding === undefined
    ? ""
    : `, embeds with ${embedding.model}${embedding.dimensions === undefined ? "" : ` (${String(embedding.dimensions)} dimensions)`}${embedding.provider === undefined ? "" : ` on ${embedding.provider}`}`;

/** A knowledge base's retrieval as its config entry says it (#1551). */
interface RetrievalSetting {
  readonly mode: string;
  readonly fusion?: {
    readonly strategy: string;
    readonly k?: number | undefined;
    readonly weights: { readonly lexical: number; readonly dense: number };
    readonly normalization?: string | undefined;
  };
  readonly candidatesPerArm?: number | undefined;
}

/** How describe prints a fusion: `rrf k 60` or `weighted min-max`, then its weights. */
const fusionText = (fusion: NonNullable<RetrievalSetting["fusion"]>): string => {
  const how =
    fusion.strategy === "rrf"
      ? `rrf k ${String(fusion.k)}`
      : `weighted ${String(fusion.normalization)}`;
  return `${how}, lexical ${String(fusion.weights.lexical)} / dense ${String(fusion.weights.dense)}`;
};

/** A knowledge base's retrieval as describe prints it (#1551): `, retrieves hybrid (rrf k 60, …, 40 per arm)`. */
export const retrievalText = (retrieval: RetrievalSetting | undefined): string => {
  if (retrieval === undefined) return "";
  const { fusion, candidatesPerArm } = retrieval;
  const detail =
    fusion === undefined ? "" : ` (${fusionText(fusion)}, ${String(candidatesPerArm)} per arm)`;
  return `, retrieves ${retrieval.mode}${detail}`;
};
