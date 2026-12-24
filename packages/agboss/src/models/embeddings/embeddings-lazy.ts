import type { GcpAuth } from "../../cloud/auth-descriptors.js";
import { lazyLoad } from "../../infrastructure/clock.js";
import type { ModelCapabilities } from "../capabilities.js";
import type {
  DriverEmbeddingRequest,
  EmbeddingAnswer,
  ProviderConnection,
  ProviderHandler,
} from "../handler.js";
import type { EmbeddingsHandler, EmbeddingsFlavourName } from "./embeddings-handler.js";

/**
 * The handler an embeddings driver makes (#1519): the one that speaks the wire (`embeddings-handler.ts`, with
 * its token source for Vertex AI) is loaded on its first call, so nothing of it loads with the package. One
 * real handler for this one, so the calls of one provider share one token source.
 */
export class LazyEmbeddingsHandler implements ProviderHandler {
  #real: Promise<EmbeddingsHandler> | undefined;

  constructor(
    private readonly flavour: EmbeddingsFlavourName,
    private readonly requestFields: Readonly<Record<string, unknown>>,
    private readonly knownModels: readonly string[] | undefined,
    /** How a Vertex driver signs in (#1618); the others have none. */
    private readonly vertexAuth?: GcpAuth,
  ) {}

  /** The real handler, made once. */
  #load(): Promise<EmbeddingsHandler> {
    this.#real ??= lazyLoad(import("./embeddings-handler.js")).then(
      (module) =>
        new module.EmbeddingsHandler(
          this.flavour,
          this.requestFields,
          this.knownModels,
          this.vertexAuth,
        ),
    );
    return this.#real;
  }

  async embed(request: DriverEmbeddingRequest): Promise<EmbeddingAnswer> {
    return (await this.#load()).embed(request);
  }

  async capabilities(
    model: string,
    connection: ProviderConnection,
  ): Promise<ModelCapabilities | undefined> {
    return (await this.#load()).capabilities(model, connection);
  }
}
