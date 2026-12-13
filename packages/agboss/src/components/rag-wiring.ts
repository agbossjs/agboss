import { ConfigError } from "../core/error-families/config-errors.js";
import type { RagRuntime } from "../rag/rag-source.js";
import { capabilitiesOf, type RagCapabilities } from "../rag/capabilities.js";
import {
  declaresRetrieval,
  resolvedRetrievalOf,
  type ResolvedRagRetrievalPolicy,
} from "../rag/retrieval-policy.js";
import { Embeddings, LiveEmbeddings } from "./embeddings.js";
import type { WorkflowServices } from "../workflow.js";
import type { Class } from "./injection.js";
import { rerankedBy, type RagMeta } from "./rag.js";

/**
 * How a `@Rag` that declares a retrieval is read (#1551): its resolved policy, its source's capabilities, the
 * `Embeddings` its query is embedded with (resolved on the first dense read) and the provider it names.
 */
export interface RetrievalWiring {
  readonly policy: ResolvedRagRetrievalPolicy;
  readonly capabilities: RagCapabilities;
  readonly embeddings: () => Embeddings;
  readonly modelProvider?: Class | undefined;
}

/**
 * The retrieval wiring of a `@Rag` (#1551); none when it declares no retrieval (lexical, as before). Its
 * `Embeddings` is the container's — a test's `mockEmbeddings`, else the application's, charged under the `@Rag`'s
 * name — resolved on the first dense call.
 */
export function retrievalWiringOf(
  meta: RagMeta,
  source: object,
  instance: (cls: Class) => unknown,
  services: WorkflowServices,
): RetrievalWiring | undefined {
  if (!declaresRetrieval(meta)) return undefined;
  const candidates = rerankedBy(meta)?.meta.candidates;
  let embeddings: Embeddings | undefined;
  return {
    policy: resolvedRetrievalOf({ ...meta, ...(candidates === undefined ? {} : { candidates }) }),
    capabilities: capabilitiesOf(source.constructor),
    embeddings: () => {
      embeddings ??= embeddingsFor(meta.name, instance, services);
      return embeddings;
    },
    ...(meta.embeddingProvider === undefined ? {} : { modelProvider: meta.embeddingProvider }),
  };
}

/** The `Embeddings` of a `@Rag`'s pipeline: the container's, the live one named after the `@Rag`. */
function embeddingsFor(
  name: string,
  instance: (cls: Class) => unknown,
  services: WorkflowServices,
): Embeddings {
  const given = instance(Embeddings);
  if (given instanceof LiveEmbeddings) return new LiveEmbeddings(`@Rag ${name}`, services.embed);
  if (given instanceof Embeddings) return given;
  throw new ConfigError.Component({
    message: `@Rag ${name}: the container's Embeddings is no Embeddings`,
  });
}

/** What a search's record says of how it retrieved (#1551): the mode, and a hybrid one's fusion. */
export const retrievalTraceOf = (
  policy: ResolvedRagRetrievalPolicy,
): NonNullable<RagRuntime["retrieval"]> =>
  policy.mode === "hybrid"
    ? { retrievalMode: policy.mode, fusion: policy.fusion.strategy }
    : { retrievalMode: policy.mode };
