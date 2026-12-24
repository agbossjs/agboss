import type { ModelCapabilities } from "../capabilities.js";
import type {
  DriverEmbeddingRequest,
  EmbeddingAnswer,
  ProviderConnection,
  ProviderHandler,
} from "../handler.js";
import { textWithin } from "../../cloud/bounded-body.js";
import { NOT_JSON, parsedJson } from "../calls/event-stream.js";
import { MOST_ANSWER_BYTES } from "./azure-errors.js";
import {
  checkedVectors,
  malformed,
  openAiAnswerOf,
  openAiTokensOf,
  tooLongRefusalOf,
} from "../embeddings/embedding-wire.js";
import { billedEmbedding } from "../embeddings/billed-requests.js";
import { transportOf, type AzureProtocol } from "./azure-handler.js";
import type { AzureTransport } from "./azure-transport.js";
import { connectionEndpointOf, azureRequestOf, deploymentOf } from "./azure-url.js";

const DIALECT = "azure-openai-embeddings";

/**
 * What speaks Azure OpenAI's embeddings (#1618), with no SDK: `POST …/embeddings` in the mode's URL, the
 * deployment (or canonical model) named as the mode asks. The answer's vectors are checked against what was
 * asked — one per text, all of one length, the length asked when one was — so a deployment that answers another
 * dimension fails closed (`ConfigError.ModelProvider`) rather than poisoning an index.
 */
export class AzureEmbeddingsHandler implements ProviderHandler {
  readonly #transports = new WeakMap<ProviderConnection, AzureTransport>();

  constructor(
    private readonly protocol: AzureProtocol,
    private readonly knownModels: readonly string[] | undefined,
  ) {}

  capabilities(model: string): Promise<ModelCapabilities | undefined> {
    return Promise.resolve(
      this.knownModels !== undefined && !this.knownModels.includes(model)
        ? undefined
        : { model, inputs: ["text"] },
    );
  }

  async embed(request: DriverEmbeddingRequest): Promise<EmbeddingAnswer> {
    const { connection, model, texts, dimensions, signal } = request;
    if (texts.length === 0) return { vectors: [], inputTokens: 0 };
    const route = {
      mode: this.protocol.mode,
      apiVersion: this.protocol.apiVersion,
      endpoint: connectionEndpointOf(connection),
      deployment: deploymentOf(model, connection.parameters),
    };
    const { url, model: bodyModel } = azureRequestOf(route, "embeddings");
    const body = JSON.stringify({
      model: bodyModel,
      input: texts,
      encoding_format: "float",
      dimensions,
    });
    return billedEmbedding(async (billed) => {
      const response = await this.#transportOf(connection)
        .post(url, body, signal)
        .catch((error: unknown) => {
          const call = { dialect: DIALECT, provider: connection.provider, model };
          throw tooLongRefusalOf(error, call) ?? error;
        });
      billed.answered(response, texts);
      const parsed = parsedJson(
        await textWithin(response, MOST_ANSWER_BYTES, `${DIALECT}: the embeddings API`),
      );
      if (parsed === NOT_JSON) throw malformed(DIALECT, "an answer that is no JSON");
      billed.counted(openAiTokensOf(parsed));
      const answer = openAiAnswerOf(parsed, texts, DIALECT);
      return {
        ...answer,
        vectors: checkedVectors(answer.vectors, { texts: texts.length, dimensions }, DIALECT),
      };
    });
  }

  #transportOf(connection: ProviderConnection): AzureTransport {
    const known = this.#transports.get(connection);
    if (known !== undefined) return known;
    const made = transportOf(this.protocol, connection);
    this.#transports.set(connection, made);
    return made;
  }
}
