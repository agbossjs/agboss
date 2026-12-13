/**
 * What a model can do, and what a provider's driver serves (#269, #1313, #1519): chat (`invoke`), decide
 * (`decide`) or embed texts as vectors (`Embeddings.embed`). A provider's driver says which; no model name does.
 */
export enum ModelKind {
  Chat = "chat",
  Decisions = "decisions",
  /** Texts in, vectors out (#1519): no stream and no output tokens — `timeout` bounds the whole call. */
  Embeddings = "embeddings",
}
