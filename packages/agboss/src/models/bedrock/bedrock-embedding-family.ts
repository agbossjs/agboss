/** The embedding families of Bedrock (#1618), told by the model's id: what wire each speaks. */
export type EmbeddingFamily = "titan" | "cohere" | "nova";

const CRIS_PREFIX = /^(?:us|eu|apac|amer|global)\./;

/** The family of an embedding model id (a cross-region profile's prefix is dropped); none for another. */
export function embeddingFamilyOf(model: string): EmbeddingFamily | undefined {
  const base = model.replace(CRIS_PREFIX, "");
  if (base.startsWith("amazon.titan-embed")) return "titan";
  if (base.startsWith("cohere.embed")) return "cohere";
  return /^amazon\.nova.*embed/.test(base) ? "nova" : undefined;
}

