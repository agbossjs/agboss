import { ConfigError } from "../core/error-families/config-errors.js";
import { canTellEmpty, hasIndex, isEmptyOf } from "./rag-source.js";
import type { RagEmptyOptions } from "./types.js";

/** When the two parts of a `CompositeHybridRagSource` hold no documents, and that both can say so. */

/** Refuses a part that has an index and cannot say it is empty, as assembly does a `@Rag` (`[rag.empty-check-missing]`). */
export function assertPartsTell(parts: readonly object[]): void {
  for (const part of parts)
    if (hasIndex(part) && !canTellEmpty(part))
      throw new ConfigError.Component({
        message: `[rag.empty-check-missing] CompositeHybridRagSource: its part ${part.constructor.name} has an index and no isEmpty — implement isEmpty(options)`,
      });
}

/**
 * Whether an arm the retrieval reads holds nothing: words alone ask the lexical part, vectors alone the dense one; a
 * hybrid retrieval is empty when either is, for its documents were then loaded into one part only.
 */
export async function arePartsEmpty(
  lexical: object,
  dense: object,
  options: RagEmptyOptions,
): Promise<boolean> {
  const { retrieval, ...scope } = options;
  if (retrieval?.mode !== "hybrid")
    return isEmptyOf(retrieval?.mode === "dense" ? dense : lexical, options);
  const words = { mode: "lexical", lexical: retrieval.lexical } as const;
  const vectors = { mode: "dense", dense: retrieval.dense } as const;
  return (
    (await isEmptyOf(lexical, { ...scope, retrieval: words })) ||
    (await isEmptyOf(dense, { ...scope, retrieval: vectors }))
  );
}
