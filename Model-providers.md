# Model providers

Every model a workflow uses — an agent's, a memory's compaction, a router's, a guardrail's, a judge's —
comes from a **model provider**: an `@ModelProvider` class from `@agboss/core/models`. A provider says how
it is reached (its **driver**: protocol, base URL, key, headers), the model names it owns, what a call
costs, how its models reason and cache by default, how many calls it takes (rate limit) and what
happens when a call fails (retry policy, circuit breaker, a fallback provider).
Introduced in #151 ([ADR-0016](ADR-0016-Model-providers)); since #266 providers are **application
infrastructure** and since #1313 each is an independent class with a driver — there is no built-in
provider and none is picked by a model's name: a component reaches one through `modelProvider`
([below](#register-them-in-the-application)).

## A provider

```ts file=src/model-providers/openrouter.model-provider.ts
import { env, secret } from "@agboss/core";
import {
  CachedPart, CacheRetention, CircuitBreakerPolicy, ModelCost, ModelFailure, ModelProvider,
  OpenRouterDriver, PromptCaching, ProviderSort, QueueBalancingStrategy, RateLimitPolicy, Reasoning,
  RetryPolicy,
} from "@agboss/core/models";
import { minutes, seconds } from "@agboss/core/units";

@ModelProvider({
  name: "openrouter-model-provider",                    // kebab-case, ends with -model-provider
  description: "OpenRouter — many models behind one OpenAI-compatible API",
  driver: OpenRouterDriver({
    apiKey: secret("OPENROUTER_API_KEY"),               // read from the process when the application starts
    baseUrl: env("OPENROUTER_BASE_URL", { default: "https://openrouter.ai/api/v1" }), // a proxy, a stub
    // OpenRouter's provider routing: skip an upstream, order the rest by price (ProviderSort, #269)
    routing: { ignore: ["Inceptron"], sort: ProviderSort.Price },
  }),
  model: "moonshotai/kimi-k2.6",                        // a component that names no model of its own
  timeout: minutes(2),                                  // per attempt, from the moment it has room
  maxStreamDuration: minutes(5),                        // a streamed answer in total, whatever chunks keep coming
  cost: ModelCost.fromResponse(),                       // OpenRouter returns usage.cost
  reasoning: Reasoning.off(),                  // components may override
  promptCaching: PromptCaching.on({                     // components may override
    retention: CacheRetention.FiveMinutes,
    cachedParts: [CachedPart.SystemPrompt, CachedPart.Tools, CachedPart.History],
  }),
  retryPolicy: RetryPolicy.exponential({                // retries one call: the only backoff
    maxAttempts: 3, initialDelay: seconds(1), maxDelay: seconds(20), jitter: true,
    retryOn: [ModelFailure.Timeout, ModelFailure.RateLimited, ModelFailure.ServerError],
  }),
  rateLimitPolicy: RateLimitPolicy.of({                 // one limit for the whole application
    maxConcurrentCalls: 8,
    perMinute: { calls: 120, tokens: 400_000 },
    balancing: QueueBalancingStrategy.TenantRoundRobin, // the default
  }),
  circuitBreakerPolicy: CircuitBreakerPolicy.fixed({ failureThreshold: 5, failureWindow: minutes(1), openDuration: seconds(30) }), // fallback?: another provider
})
export class OpenRouterModelProvider {}
```

The class is empty: the **driver** speaks the protocol. `ProviderSort.Price` / `Throughput` / `Latency` —
OpenRouter's `provider.sort`; closed sets are enums, so a string (`"price"`) does not compile.

### Pinning the host and the precision (#395)

`OpenRouterRouting` (the driver's `routing`) is OpenRouter's `provider` field in camelCase — `order`,
`only`, `ignore` (hosts by OpenRouter's slug: `fireworks`, `together`), `sort`, `quantizations`
(`Quantization.Int4`, `Int8`, `Fp4`, `Fp6`, `Fp8`, `Fp16`, `Bf16`, `Fp32`, `Unknown`) and
`allowFallbacks`. The TypeScript API is camelCase everywhere; only the body sent to OpenRouter is
snake_case (`allow_fallbacks`). Pin a host and a precision when answers must not drift between
upstreams — an eval, a benchmark, a cassette recorded once:

<!-- snippet-context
import { secret } from "@agboss/core";
import { ModelCost, ModelProvider, OpenRouterDriver, PromptCaching, Quantization, Reasoning, CircuitBreakerPolicy } from "@agboss/core/models";
import { minutes, seconds } from "@agboss/core/units";
-->

```ts
@ModelProvider({
  name: "pinned-openrouter-model-provider",
  description: "Kimi on Fireworks at bf16, no fallback",
  driver: OpenRouterDriver({
    apiKey: secret("OPENROUTER_API_KEY"),
    routing: { only: ["fireworks"], quantizations: [Quantization.Bf16], allowFallbacks: false },
  }),
  model: "moonshotai/kimi-k2.6",
  timeout: minutes(2),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromResponse(),
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
  circuitBreakerPolicy: CircuitBreakerPolicy.fixed({ failureThreshold: 5, failureWindow: minutes(1), openDuration: seconds(30) }),
})
export class PinnedOpenRouterModelProvider {}
```

Every call's `UsageRecord.servedBy` names the host that served it — OpenRouter's `provider` of the
answer, plain or streamed (absent when a provider does not say). `agboss gate check --models` asks
OpenRouter for each model's endpoints (`GET /models/<model>/endpoints`) and reports
`[model.no-matching-endpoint]` for a pinned host (`only`) that does not serve the model, and for
pinned `quantizations` no allowed host (in `only`, not in `ignore`) serves it at; the endpoints are
never asked at startup.

### Drivers

| Driver                                                                    | What it speaks                                                                                                                                                                                            |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OpenAiCompatibleDriver({ baseUrl, apiKey?, headers?, requestFields? })`  | any OpenAI-compatible server (OpenAI, LiteLLM, vLLM, Ollama, Groq, DeepSeek, …): the Chat Completions API and `GET /models`; `requestFields` are extra body fields                                        |
| `OpenRouterDriver({ apiKey, baseUrl?, headers?, routing?, transforms? })` | OpenRouter's dialect: `reasoning: { effort \| max_tokens, exclude }`, `usage: { include: true }` (the cost in every answer), `cache_control` markers for Anthropic and Google models                      |
| `GeminiDriver({ apiKey, baseUrl?, headers? })`                            | Gemini on Google AI Studio, with no SDK: `generateContent` and `streamGenerateContent?alt=sse`, the key in `x-goog-api-key`; tools, `thoughtSignature`, thinking, files, exact usage — [below](#gemini-on-ai-studio-and-vertex-ai-1518) |
| `VertexGeminiDriver({ project, location, auth?, credentials?, tokenUrl?, headers? })` | the same wire on Vertex AI (a region or `global`), authenticated by `GcpAuth` (the workload's identity by default, or a service-account key exchanged for an OAuth2 token, signed with `node:crypto`) — [below](#gemini-on-ai-studio-and-vertex-ai-1518) |
| `DecisionsDriver({ baseUrl, apiKey?, headers?, path?, knownModels? })`    | OpenRouter's Decisions API: the decision models (`DECISION_MODELS`: `typesafe/jev-*`, `openai/gpt-6-luna-decisions`, pplx-decider, Clef, …) for **decisions only** — routers, guardrails, judges; no chat |
| `AnthropicDriver({ apiKey, baseUrl?, anthropicVersion?, betas?, headers? })` | Anthropic's own API, no SDK (#1517): `POST /v1/messages` (JSON and SSE) and `GET /v1/models`, native `cache_control`, `thinking` blocks, image and PDF blocks |
| `BedrockDriver({ region, auth?, baseUrl?, headers?, guardrail?, knownModels? })` | Claude, Nova, Llama, Mistral, DeepSeek on Amazon Bedrock, with no AWS SDK (#1618): `Converse` and `ConverseStream`, SigV4-signed by the workload's IAM role or by keys — [below](#aws-bedrock-bedrockdriver-1618) |
| `BedrockEmbeddingsDriver({ region, auth?, baseUrl?, headers?, normalize?, maxBatchSize?, knownModels? })` | Titan Text Embeddings v2, Cohere Embed v3 and v4, Amazon Nova's, by `InvokeModel` — [Embeddings](#embeddings-1519) |
| `AzureOpenAIDriver({ endpoint, auth, mode?, apiVersion?, deployments?, headers?, knownModels? })` | Azure OpenAI and Azure AI Foundry with no SDK (#1618): Chat Completions and SSE over `fetch`, an `api-key` or a Microsoft Entra ID bearer — [below](#azure-openai-azureopenaidriver-1618) |
| `AzureOpenAIEmbeddingsDriver({ endpoint, auth, mode?, apiVersion?, deployments?, headers?, maxBatchSize?, knownModels? })` | Azure OpenAI's `…/embeddings` in the same three modes — [Embeddings](#embeddings-1519) |
| a transport class                                                         | `complete(request)`, below — an SDK, a corporate gateway                                                                                                                                                  |

`baseUrl`, `apiKey` and header values are text, `env(…)` or `secret(…)` references read from the process
once, at start (a provider never reads `process.env` itself); a missing key fails the start of an
application that calls the provider, naming its variable, never a value. Only a provider a model of the
application resolves to is connected at start (#716): an application whose workflows call no model needs no
key at all. Tests script or replay models and need none.

### Anthropic: `AnthropicDriver` (#1517)

```ts file=src/model-providers/anthropic.model-provider.ts
import { secret } from "@agboss/core";
import { AnthropicDriver, ModelCost, ModelProvider } from "@agboss/core/models";
import { minutes, seconds, usd } from "@agboss/core/units";

@ModelProvider({
  driver: AnthropicDriver({ apiKey: secret("ANTHROPIC_API_KEY") }),
  model: "claude-sonnet-4-5",
  timeout: seconds(60),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromPrices({
    "claude-sonnet-4-5": {
      inputPerMillion: usd(3),
      outputPerMillion: usd(15),
      cacheReadPerMillion: usd(0.3),
      cacheWritePerMillion: usd(3.75),
      cacheWrite1hPerMillion: usd(6),
    },
  }),
})
class Anthropic {}
```

The driver speaks Anthropic's Messages API itself — no `@anthropic-ai/sdk`, no OpenAI-compatible shim — over the
provider's connection, so every call keeps the provider's `timeout`, `retryPolicy`, `rateLimitPolicy` and
`circuitBreakerPolicy`. `baseUrl` defaults to `https://api.anthropic.com`, `anthropicVersion` to `2023-06-01`;
`betas` are sent as `anthropic-beta`. Claude on AWS Bedrock is `BedrockDriver` ([below](#aws-bedrock-bedrockdriver-1618)); Claude on Vertex AI is not part of it.

- **Prompt caching.** `PromptCaching.on()` (and the provider's automatic caching) places at most four
  `cache_control: { type: "ephemeral" }` breakpoints, the API's ceiling: the last tool (`CachedPart.Tools`), the last
  system block (`SystemPrompt`), and with `History` the last block of the penultimate assistant turn and of the newest
  turn. `CacheRetention.OneHour` adds `ttl: "1h"` to each; `OneDay` is refused (the API keeps a prompt for 5 minutes
  or an hour). Tools are sorted by name, so the prefix is the same bytes in every execution.
- **Extended thinking.** `Reasoning.on({ budget: { tokens } })` sends `thinking: { type: "enabled", budget_tokens }`
  and `max_tokens = maxTokens + budget.tokens` (the budget is at least 1024 tokens and is paid on top of
  `maxTokens`, #1462); `Reasoning.on({ effort })` sends `thinking: { type: "adaptive" }` with `output_config.effort`
  (`xhigh` is the API's `max`) and `max_tokens = maxTokens`. The API takes no `temperature` beside thinking, so none
  is sent. The `thinking` and `redacted_thinking` blocks of an answer stay in the message — signature intact, and in
  the sealed checkpoint under `piiSecret` — and go back with the tool results of the same turn. With a `fallback`, each
  block names the dialect that wrote it, and only a model of that dialect is sent it: neither Bedrock nor Anthropic
  gets a block the other signed; a tool turn another provider began is continued without
  thinking, never with a block the API would refuse.
- **Files.** An image part (JPEG, PNG, GIF, WebP) is an `image` block, a PDF a `document` block; any other part is
  `model.unsupported-input`, never sent.
- **Usage and cost.** The API's `input_tokens` counts the uncached input alone; the driver reports
  `inputTokens = input_tokens + cache_read_input_tokens + cache_creation_input_tokens`, so `CostLedger` and the
  budgets price the cache reads (`cacheReadPerMillion`) and writes (`cacheWritePerMillion`; the one-hour writes
  `cacheWrite1hPerMillion`, which a table needs when the call used `OneHour`) exactly. A malformed usage fails the
  call the same way streamed or not.
- **Streams.** `message_stop` ends a stream; an `error` event inside the HTTP 200 is the failure its type means
  (`overloaded_error` / `api_error` a server's, `rate_limit_error` a 429, `invalid_request_error` and the
  authentication errors the caller's own), retried before any content and never a success after it. A stream that
  fails mid-way charges the input tokens `message_start` reported and the output counted from what came.
- **Snapshot.** `message.model` is the model that served the call: the manifest's `modelSnapshot` guard (#1461)
  compares it with the sealed one.

### Gemini on AI Studio and Vertex AI (#1518)

Two drivers speak Gemini's own API, with no `@google/genai` and no `google-auth-library`: one wire, two
ways to sign in. Both give the agent's tool loop, streamed or not, the thinking settings of the model,
images, PDFs and audio, and the exact usage of every answer.

```ts file=src/model-providers/gemini.model-provider.ts
import { env, secret } from "@agboss/core";
import {
  GeminiDriver, ModelCost, ModelProvider, PromptCaching, Reasoning, VertexGeminiDriver,
} from "@agboss/core/models";
import { seconds, usd } from "@agboss/core/units";

const PRICES = ModelCost.fromPrices({
  "gemini-2.5-flash": { inputPerMillion: usd(0.3), outputPerMillion: usd(2.5), cacheReadPerMillion: usd(0.075) },
});

@ModelProvider({
  name: "gemini-model-provider",
  description: "Gemini on Google AI Studio",
  driver: GeminiDriver({ apiKey: secret("GEMINI_API_KEY") }), // baseUrl? for a proxy or a stub
  timeout: seconds(60),
  maxStreamDuration: seconds(300),
  cost: PRICES,
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
})
export class GeminiModelProvider {}

@ModelProvider({
  name: "vertex-model-provider",
  description: "Gemini on Vertex AI, in a region",
  driver: VertexGeminiDriver({
    project: env("GCP_PROJECT"),                  // text or env(…); describe prints it
    location: "europe-west4",                     // a region, or "global"
    credentials: secret("GCP_SERVICE_ACCOUNT_JSON"), // the key's JSON, in a secret — never a file on the machine
  }),
  timeout: seconds(60),
  maxStreamDuration: seconds(300),
  cost: PRICES,
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
})
export class VertexModelProvider {}
```

- **Endpoints.** AI Studio: `https://generativelanguage.googleapis.com/v1beta` (`baseUrl` replaces it).
  Vertex: `https://<location>-aiplatform.googleapis.com/v1/projects/<project>/locations/<location>/publishers/google`,
  or `https://aiplatform.googleapis.com/v1/projects/<project>/locations/global/publishers/google` for
  `"global"`. A `project` or `location` that holds anything but letters, digits and `. _ : -` is refused: it
  would change the URL. The model name is the model id (`gemini-2.5-flash`, a `models/` prefix is dropped).
- **Credentials: `auth`, a `GcpAuth` (#1618).** `auth: GcpAuth.workloadIdentity({ serviceAccountEmail?, scopes?,
  metadataTimeout? })` is the identity GKE and Compute Engine give the workload through the metadata server, and it is
  **the default**: a driver given neither `auth` nor `credentials` signs in with it (as `BedrockDriver` defaults to
  `AwsAuth.iam()`). `auth: GcpAuth.serviceAccount(secret("…"), { tokenUrl?, scopes?, exchangeTimeout? })` is a
  service-account key (its JSON) read only from its secret, never from `~/.config/gcloud`. `credentials` and `tokenUrl`
  of 0.1.3 stay as the shorthand of `GcpAuth.serviceAccount(credentials, { tokenUrl })`; `auth` together with either of
  them is a configuration error, as is a `tokenUrl` with no `credentials`: none is picked silently. `scopes` default to
  `https://www.googleapis.com/auth/cloud-platform`. `VertexGeminiEmbeddingsDriver` takes the same options.
  `describe` prints the project, the region and `gcp-service-account` or `gcp-workload-identity`, never a key. A key
  is parsed once: `client_email` and an RSA `private_key` that signs; a malformed one fails the start and
  `agboss gate check --models` with the field that is wrong and none of its bytes.
- **The token.** A service account's RS256 assertion (for the `scopes`, `iat`, `exp = iat + 3600`) is exchanged at the
  key's `token_uri` (`tokenUrl` overrides it; https only), or the metadata server is asked for a token, **on a
  transport of its own**: bounded by `exchangeTimeout` / `metadataTimeout` on the runtime clock, never through the
  provider's `fetch`. A token endpoint that fails (a 5xx, a 429, no answer) spends no model retry or rate-limit slot and
  never opens the model's circuit breaker; it fails the call as an outage of the credential service, which the
  provider's `fallback` takes over. One token is kept per provider; a token with less than five minutes left is
  exchanged anew, single-flight on the runtime clock, so concurrent calls make one exchange and none is dropped; a
  refresh that fails while the token is still good does not fail the call. A `401` from the API drops the token and
  the call is sent once more with a new one.
- **Thinking.** `Reasoning.on({ budget: { tokens } })` is `thinkingBudget` on Gemini 2.5 (the budget is
  counted on top of `maxTokens`, so `maxOutputTokens` is their sum; `Reasoning.off()` is a budget of 0 on
  Flash and Flash-Lite, and is refused on 2.5 Pro). `Reasoning.on({ effort })` is `thinkingLevel`
  (`minimal`, `low`, `medium`, `high`) on Gemini 3, whose `maxTokens` holds the thinking and the answer
  together; a model that does not think takes neither. What the model cannot take is `model.unsupported-setting`
  at start — nothing is replaced by a nearby setting.
- **Tools and `thoughtSignature`.** Tools go as `functionDeclarations` with their JSON Schema, sorted by
  name; `tool_choice` as `toolConfig`; a JSON-schema `response_format` as `responseJsonSchema` (not together
  with tools, which Gemini does not take). Gemini 3 signs the thinking behind a function call
  (`thoughtSignature`) and wants it back with that call: it travels on the tool call itself, with the model that
  signed it, through every copy the loop makes, and is sent back to that model only. A call another model
  made, or a Gemini of another name, goes without one.
- **Files.** Images (PNG, JPEG, WebP, HEIC, HEIF), PDF, audio (WAV, MP3, AIFF, AAC, OGG, FLAC) and video
  go as `inlineData`; any other type is `model.unsupported-input`, never retried.
- **Usage and cost.** `inputTokens` is `promptTokenCount` (it already includes the cached tokens),
  `outputTokens` is `candidatesTokenCount + thoughtsTokenCount` (the thinking is billed as output and left out
  of the candidates), `cacheReadTokens` is `cachedContentTokenCount`, `cacheWriteTokens` is 0. The
  ledger, `@Budget` and the token rate limit (`perMinute.tokens`, read from `totalTokenCount`) all see the thinking.
  Prices come from the provider's `cost` table: Gemini reports no cost of its own.
- **Caching.** Gemini 2.5 and later cache a repeated prefix on their own and report it as
  `cachedContentTokenCount`; no request setting asks for it, so an explicit `PromptCaching.on(…)` on a Gemini
  model is `model.unsupported-setting`, while the provider's default (automatic) caching stays silent.
- **Failures.** A `429` / `RESOURCE_EXHAUSTED` is `ModelFailure.RateLimited`, `5xx` / `UNAVAILABLE` / `INTERNAL`
  a server's, `DEADLINE_EXCEEDED` a timeout; a request error (`400`, `403`, `404`) is not retried and not the
  provider's. A stream has no `[DONE]`: it is complete when a candidate says why it ended
  (`finishReason`), and one that ends without it is a failed call. An answer that ends with
  `MALFORMED_FUNCTION_CALL`, `OTHER` or any reason that is no answer fails the call — its tokens still charged —
  and is never handed on as a short reply. `modelVersion` is the model the API says it served: a sealed
  `modelSnapshot` ([ADR-0042](ADR-0042-A-build-is-a-manifest-that-start-verifies)) holds the reply to it.

### Cloud auth: `AwsAuth`, `AzureAuth`, `GcpAuth` (#1618)

How a cloud driver authenticates is a value of its own, plain frozen data — nothing is loaded, read or signed
until a call is made, and every `env(…)` and `secret(…)` in it is found by `agboss check`:

| Descriptor | What it is | What `agboss check` asks of the process |
| --- | --- | --- |
| `AwsAuth.iam({ roleArn?, externalId?, roleSessionName?, metadataTimeout?, exchangeTimeout? })` | the role the workload runs as (the default of `BedrockDriver`) | nothing: no `AWS_ACCESS_KEY_ID` |
| `AwsAuth.credentials({ accessKeyId, secretAccessKey, sessionToken? })` | keys held in `secret(…)`s; never looked for on the machine | each secret (`sessionToken` may be `secret.optional`) |
| `AzureAuth.apiKey(secret("…"))` | an Azure OpenAI key, sent as `api-key` | the secret |
| `AzureAuth.entraId({ clientId?, tenantId?, clientSecret?, scope?, authorityHost?, metadataTimeout?, exchangeTimeout? })` | a Microsoft Entra ID bearer token | `clientSecret` only when given |
| `GcpAuth.serviceAccount(secret("…"), { tokenUrl?, scopes?, exchangeTimeout? })`, `GcpAuth.workloadIdentity({ serviceAccountEmail?, scopes?, metadataTimeout? })` | a service-account key, or the metadata server's identity | the secret, if any |

`AwsAuth.iam()` finds its keys the way the SDKs do, in this order: `AWS_ACCESS_KEY_ID` and
`AWS_SECRET_ACCESS_KEY` of the process; EKS Pod Identity (`AWS_CONTAINER_CREDENTIALS_FULL_URI` and
`AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE`); IRSA (`AWS_WEB_IDENTITY_TOKEN_FILE` and `AWS_ROLE_ARN`, one unsigned
`AssumeRoleWithWebIdentity`); the ECS task role (`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`); the EC2 instance
profile (IMDSv2). A `roleArn` then assumes that role over the keys found (a SigV4-signed STS `AssumeRole`, with
`externalId` and `roleSessionName`). `AzureAuth.entraId()` is, in this order: a service principal when
`clientSecret` is given (`client_credentials`); AKS Workload Identity (`AZURE_FEDERATED_TOKEN_FILE`, with
`AZURE_CLIENT_ID` and `AZURE_TENANT_ID`: the projected token is the client assertion); a managed identity
(`IDENTITY_ENDPOINT` and `IDENTITY_HEADER` on App Service and Container Apps, else the instance metadata
service). The default `scope` is `https://cognitiveservices.azure.com/.default`.

`AWS_ACCESS_KEY_ID` set without `AWS_SECRET_ACCESS_KEY`, or the other way round, fails closed, naming the two
variables: it never falls through to a metadata service. So does `AWS_WEB_IDENTITY_TOKEN_FILE` without
`AWS_ROLE_ARN`.

- **Renewed before they end.** Temporary keys and tokens are renewed on the runtime clock five minutes before
  they expire, behind the ones in hand: a call that has valid keys never waits for STS or Entra ID, and one
  exchange runs for every caller (single flight). With no valid keys the callers wait for that one exchange
  together. An exchange that fails is not tried again for a backoff — one second, doubled after each failure in
  a row up to a minute — during which a caller with valid keys keeps using them and one without gets the same
  failure at once. A key the service refuses (`ExpiredToken`, a `401`) is dropped and the call is made once more
  with a new one. A value that lives five minutes or less is renewed behind its callers at most once every half of
  its life (and at least a minute apart), and one that arrives already expired — a clock ahead of the service's —
  is a failed exchange, backed off, never a storm of them. `GcpAuth.serviceAccount` is renewed the same way.
- **Never anywhere else.** A credential is fetched from the URL a variable names only when it is the identity
  agent's own address: EKS Pod Identity's `AWS_CONTAINER_CREDENTIALS_FULL_URI` (`169.254.170.23`,
  `[fd00:ec2::23]`, `127.0.0.1`, `[::1]`, `localhost`) and Azure's `IDENTITY_ENDPOINT` (a loopback or an IPv4
  link-local address, never a name such as `169.254.1.1.evil.com`). A variable that names another host
  (`AWS_CONTAINER_CREDENTIALS_FULL_URI=https://evil.example.com`) is refused before a request is made, naming the
  variable and never the URL. Every other service is at its fixed address — ECS `169.254.170.2`
  (`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` is only a path on it), EC2 and Azure IMDS `169.254.169.254`, Google's
  `metadata.google.internal` — and a refused exchange names its error code, never a key, a token or a signature.
- **A fetch of their own.** Token and metadata requests never go through the model provider's `fetch`: no model
  retry, rate limit or breaker — a credential that fails never opens the breaker of the model it was for. They
  follow no redirect, and each — its body included — is bounded by `metadataTimeout` (a metadata service, default
  `seconds(1)`) or `exchangeTimeout` (STS, Entra ID, Google's token endpoint, default `seconds(10)`), settings of
  `AwsAuth.iam`, `AzureAuth.entraId` and `GcpAuth`, on the runtime clock. An answer is read up to 1 MiB. A request
  that fails names the service, never what it sent. A failure of the service's own — no answer in time, the
  network, a `408`, `429` or `5xx` — is a `ModelProviderFailureError`: the call fails over to the provider's
  `fallback` as a model's outage would. A refusal (a `4xx`) is a `ConfigError`.
- **Header values checked when read.** A secret or token that goes into a header — an access key id, a session
  token, `AWS_CONTAINER_AUTHORIZATION_TOKEN` (trimmed), `IDENTITY_HEADER`, a bearer a token endpoint answers — is
  printable ASCII or refused naming its setting, never its value.
- **Token files.** A token file a variable names (`AWS_WEB_IDENTITY_TOKEN_FILE`,
  `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE`, `AZURE_FEDERATED_TOKEN_FILE`) is followed through its symbolic links,
  as Kubernetes projects it, and read only when it is a regular file of at most 64 KiB: a FIFO or a device is
  refused, never read.

### AWS Bedrock: `BedrockDriver` (#1618)

```ts file=src/model-providers/bedrock.driver-provider.ts
import { env } from "@agboss/core";
import { AwsAuth, BedrockDriver, ModelCost, ModelProvider, PromptCaching, Reasoning } from "@agboss/core/models";
import { minutes, seconds, usd } from "@agboss/core/units";

@ModelProvider({
  driver: BedrockDriver({ region: env("AWS_REGION"), auth: AwsAuth.iam() }),
  model: "us.anthropic.claude-sonnet-4-20250514-v1:0",
  timeout: seconds(60),
  maxStreamDuration: minutes(5),
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.on(),
  cost: ModelCost.fromPrices({
    "us.anthropic.claude-sonnet-4-20250514-v1:0": {
      inputPerMillion: usd(3),
      outputPerMillion: usd(15),
      cacheReadPerMillion: usd(0.3),
      cacheWritePerMillion: usd(3.75),
    },
  }),
})
class BedrockClaude {}
```

The driver speaks Bedrock's runtime API itself — no `@aws-sdk/*` — over the provider's connection, so every
call keeps the provider's `timeout`, `retryPolicy`, `rateLimitPolicy` and `circuitBreakerPolicy`:
`POST /model/{id}/converse` and `/converse-stream`, signed with SigV4 (service `bedrock`; the session token as
`x-amz-security-token`), following no redirect. The model id is one path segment, its ARN colons and slashes
encoded (`.` and `..` are refused: they would be resolved away). `baseUrl` defaults to
`https://bedrock-runtime.<region>.amazonaws.com`; a VPC endpoint or a proxy otherwise — `https:`, or `http:` only
to `localhost`, `127.0.0.1` or `[::1]` (LocalStack). The keys of `AwsAuth.iam()` come over the connection's raw
transport, never the model's: their requests have their own timeouts and never open the model's breaker. Each attempt
of a call is signed when it is sent — a retry, a 429's pause or a wait in the rate limit's queue never sends an aged
signature or keys rotated since — and what is signed is the request's headers as they go on the wire. The signing runs
before the attempt's `timeout` starts, under the call's own signal: a slow credential service is never the model's
timeout, and its outage fails the call over to the provider's `fallback` without counting against the breaker — but a
half-open breaker's probe that could not be signed counts as a failed probe and opens it again: it cannot show the
provider is back. A cancel while signing tells the breaker nothing, as a cancel during the send does; the signing waits
no longer than the credential service's own `metadataTimeout` / `exchangeTimeout`. The provider's fetch reads an answer up to 64 MiB and stops there; an
error's body is read up to 1 MiB. The role needs
`bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` and nothing else: the driver never calls
`ListFoundationModels`.

- **Capabilities, offline.** No network call and no table of model families (review 0.1.4 I-6): every model id is
  served with Converse's `temperature` and `maxTokens`, and what it takes beyond — inputs, reasoning, caching — is
  the provider's to say, its refusal a `BedrockError` of status 400. A model of a new generation is never refused at
  `agboss check` for a list that has not heard of it. An application inference profile or a custom model — an
  ARN — is served when `knownModels` lists it, with the baseline of a text model; an unlisted one is
  `[model.unknown-model]`. What the wire has no word for is refused where the request is made: a day of caching
  (`CacheRetention.OneDay`; `cachePoint.ttl` is `5m` or `1h`).
- **No credentials at all.** With `auth` left out, no cloud workload's credential variables
  (`AWS_WEB_IDENTITY_TOKEN_FILE`, `AWS_CONTAINER_CREDENTIALS_*`, `IDENTITY_ENDPOINT`, `AZURE_FEDERATED_TOKEN_FILE`,
  `GCE_METADATA_HOST`, `KUBERNETES_SERVICE_HOST`) and an instance metadata service that never answered in the process
  and does not answer now, a call fails with `ConfigError.CredentialsUnavailable` — not an outage, so no fallback hides
  a forgotten key — and the framework's log says so once (`model-provider.credentials-unavailable`). An explicit
  `AwsAuth.iam()`, any of those variables, or a metadata service that answered once keeps its silence an outage.
- **Prompt caching.** At most four `cachePoint` blocks, the API's ceiling: after the last tool, the last
  system block, and with `History` the penultimate assistant turn and the newest turn — never after an empty
  text or a `reasoningContent`. `CacheRetention.OneHour` adds `ttl: "1h"` to each; a model that keeps five minutes
  only is Bedrock's to refuse (a `BedrockError` of status 400).
- **Temperature and reasoning.** They follow the use's settings, never a model's name. A `temperature` is sent only
  when one is set, and never beside reasoning. `Reasoning.on({ budget: { tokens } })` is
  `additionalModelRequestFields.thinking: { type: "enabled", budget_tokens }` with `inferenceConfig.maxTokens =
  maxTokens + budget.tokens`; `Reasoning.on({ effort })` is Converse's own `outputConfig.effort`, in its own word
  (`xhigh` is `xhigh`), within `maxTokens`; with both set, both are sent. Whether a model takes one is Bedrock's to say:
  its refusal is a `BedrockError` of status 400. The
  `reasoningContent` of an answer (its text and signature, or a redacted block) stays in the message and goes back
  with the tool results of the same turn, under a `fallback` too; a tool turn another provider began is
  continued without thinking.
- **Files and guardrails.** An image (JPEG, PNG, GIF, WebP), a document (PDF, CSV, DOC, XLS, HTML, TXT, MD) or a
  video is a Converse block; any other part is `model.unsupported-input`. Converse refuses two documents of one name,
  so a repeated name gets a number in the order the documents come (`report`, `report (2)`): what a conversation already
  sent keeps its names, and its cached prefix. `guardrail: { guardrailIdentifier,
  guardrailVersion }` is sent as `guardrailConfig`; an intervention is the `content_filter` finish reason.
- **Usage and cost.** `inputTokens = inputTokens + cacheReadInputTokens + cacheWriteInputTokens`, so the ledger and
  the budgets price the cache reads and writes exactly — the writes kept for an hour (`cacheDetails`) by
  `cacheWrite1hPerMillion`. Converse names no model in its answer: the snapshot guard
  reads the model that was asked for.
- **Streams.** `ConverseStream` is `application/vnd.amazon.eventstream`: binary frames, each checked
  (CRC32 of the prelude and of the message, a 16 MiB cap) however the bytes are split. The stream is complete at
  its `metadata` frame, which carries the usage. A `throttlingException` before any content is a rate limit,
  `serviceUnavailableException`, `internalServerException` and `modelStreamErrorException` a server's — retried
  under the `retryPolicy`; `validationException` and `accessDeniedException` are the caller's own. A corrupt frame,
  an exception after content, a stall past `timeout` or a run past `maxStreamDuration` fails the call and the
  breaker counts it; what the stream had used (Converse reports usage only at the end: the request's own estimate
  of the input, the output counted from what came) is charged (#1399).

### Azure OpenAI: `AzureOpenAIDriver` (#1618)

```ts file=src/model-providers/azure.driver-provider.ts
import { env } from "@agboss/core";
import { AzureAuth, AzureOpenAIDriver, ModelCost, ModelProvider, Reasoning } from "@agboss/core/models";
import { minutes, seconds, usd } from "@agboss/core/units";

@ModelProvider({
  driver: AzureOpenAIDriver({
    endpoint: env("AZURE_OPENAI_ENDPOINT"),
    auth: AzureAuth.entraId(),
    // a canonical model name; the resource names its deployments as it likes
    deployments: { "gpt-4.1": env("AZURE_DEPLOYMENT") },
  }),
  model: "gpt-4.1",
  timeout: seconds(60),
  maxStreamDuration: minutes(5),
  reasoning: Reasoning.off(),
  cost: ModelCost.fromPrices({
    "gpt-4.1": { inputPerMillion: usd(2), outputPerMillion: usd(8), cacheReadPerMillion: usd(0.5) },
  }),
})
class AzureGpt {}
```

Chat Completions and its server-sent events over `fetch`: no `openai`, no `@azure/identity`. `mode` says how a
model is addressed: `"deployments"` (default) `POST {endpoint}/openai/deployments/{deployment}/chat/completions?api-version=…`
(the deployment is one URL segment, checked), `"v1"` `POST {endpoint}/openai/v1/chat/completions` with the
deployment as the body's `model`, `"foundry"` `POST {endpoint}/models/chat/completions?api-version=…`. `apiVersion`
defaults to `2025-04-01-preview` in `deployments` mode and to `2024-05-01-preview` in `foundry` mode — the one version
the Azure AI Model Inference API's specification defines (the `v1` API takes none). `deployments` maps a canonical model name to a
deployment name (a text or an `env(…)`): the request body is shaped by the canonical name, `o4-mini` behind `corp-o4`.

- **Capabilities.** No table of model families (review 0.1.4 I-6): every model is served in every mode, nothing is
  declared, so nothing is refused at `agboss check` — a setting the model does not take is Azure's to refuse, an
  `AzureError` of status 400. `knownModels` is kept as part of the provider's identity.
- **Caching and reasoning.** `PromptCaching.on({ key })` sends `prompt_cache_key`, a day's retention
  `prompt_cache_retention: "24h"`; an hour is refused where the request is made. The reported `cached_tokens` are
  the cache reads, exact. The body follows the use's settings, never a model's name: `Reasoning.on({ effort })` is
  `reasoning_effort` with `max_completion_tokens` and no `temperature` (a budget is refused); reasoning off is
  `max_completion_tokens` — `max_tokens` in `foundry` mode — with a `temperature` only when one is set (a
  temperature set nowhere is sent by no Azure request). What a model refuses is an `AzureError` of status 400.
- **Streams.** `stream_options: { include_usage: true }`; the first chunk Azure sends can carry no choice, only the
  prompt's content-filter annotation (`prompt_filter_results`), and is skipped. A `content_filter` finish reason is
  kept as `FinishReason.ContentFilter`. An `error` event is the status its code means — `rate_limit_exceeded` a
  `429` (retried, the provider's), `content_filter` and `invalid_request_error` a `400` (the caller's), any other
  the server's. A stream that ends before its usage is an incomplete call, charged what it had.
- **Entra tokens.** A bearer is read for each request and renewed behind the one in hand before it ends; a `401`
  drops it, one new token is exchanged for every request in flight and the call is made again once. Its requests
  go over the connection's raw transport, never the model's — they never open the model's breaker. An `api-key`
  is not renewed; a missing one is said to be missing, and one a header cannot carry is refused naming
  `AzureAuth.apiKey`, never its value.
- **Where it goes.** `endpoint` must be `https:` (or `http:` only to `localhost`, `127.0.0.1` or `[::1]`), with no
  `?` and no `#` anywhere in it (not even a bare one), and a completion follows no redirect: a key or a bearer reaches
  the endpoint it was meant for and nowhere else. The provider's fetch reads an answer up to 64 MiB and stops there;
  an error's body is read up to 1 MiB.

### Embeddings (#1519)

`ModelKind.Embeddings` is a third kind of provider: texts in, vectors out. Three zero-SDK drivers speak it —
`OpenAiCompatibleEmbeddingsDriver({ baseUrl, apiKey?, headers?, requestFields?, maxBatchSize?, knownModels? })`
(`POST {baseUrl}/embeddings`: OpenAI, Ollama, vLLM, TEI, LiteLLM, Jina), `GeminiEmbeddingsDriver({ apiKey,
baseUrl?, headers?, maxBatchSize?, knownModels? })` (AI Studio's `:batchEmbedContents`) and
`VertexGeminiEmbeddingsDriver({ project, location, auth?, credentials?, tokenUrl?, headers?, maxBatchSize?, knownModels? })`
(Vertex AI's `:predict`, signed in as #1518's Gemini driver is), and, on the clouds (#1618),
`BedrockEmbeddingsDriver({ region, auth?, baseUrl?, headers?, normalize?, maxBatchSize?, knownModels? })` and
`AzureOpenAIEmbeddingsDriver({ endpoint, auth, mode?, apiVersion?, deployments?, headers?, maxBatchSize?, knownModels? })`.

```ts file=src/model-providers/embeddings.model-provider.ts
import { secret } from "@agboss/core";
import { ModelCost, ModelProvider, OpenAiCompatibleEmbeddingsDriver } from "@agboss/core/models";
import { seconds, usd } from "@agboss/core/units";

@ModelProvider({
  name: "embeddings-model-provider",
  description: "OpenAI's embeddings",
  driver: OpenAiCompatibleEmbeddingsDriver({
    baseUrl: "https://api.openai.com/v1",
    apiKey: secret("OPENAI_API_KEY"),
  }),
  timeout: seconds(30), // the whole call: an embedding does not stream
  cost: ModelCost.fromPrices({
    "text-embedding-3-small": { inputPerMillion: usd(0.02), outputPerMillion: usd(0) },
  }),
})
export class EmbeddingsModelProvider {}
```

- **No stream, no output.** An embeddings provider takes no `maxStreamDuration` and its uses no `maxTokens`
  (`[limits.max-tokens-required]` does not apply); `timeout` bounds the
  whole call, and the worst case of a use is its timeout times its attempts with 0 output tokens. It has no
  `fallback` (`[model.incompatible-fallback-provider]`): another model's vectors do not match the index.
- **Which provider.** A use names its model; the provider is the one `ModelKind.Embeddings` provider of the
  application that serves it (`knownModels` lists them, none listed: any), or the one named
  (`@Rag({ embeddingProvider })`, `embed(…, { modelProvider })`). None, or several and none named, is
  `[model.unserved-embedding-model]`; a chat or decisions provider named for embeddings is
  `[model.incompatible-provider]`. So a profile that lists a local Ollama in place of the cloud provider
  changes no code.
- **Batches.** A list of texts goes in one request, whatever the model or the count (#1732): the framework sets no
  ceiling of its own, so a model that takes fewer texts is refused by the provider, as a typed error
  (`EmbeddingsApiError` for OpenAI-compatible endpoints, `GeminiApiError` on AI Studio and Vertex AI) with its HTTP
  `status`. Set the driver's `maxBatchSize` (1–2048, on every batch-capable driver) to the ceiling of your model, such
  as 1 for Vertex AI's `gemini-embedding-001` or 96 for Cohere on Bedrock, and a longer list is split into requests of
  at most that many; a bulk `@Rag` index build over thousands of chunks wants it set to the provider's published limit.
  Every request goes through the provider's `fetch`:
  its timeout, its retry policy with `Retry-After` on the runtime clock, its rate limit (`perMinute.tokens` reads
  the answer's `total_tokens` / `token_count`) and its breaker.
- **Answers.** The vectors are read in the order of the texts (OpenAI's `index`, which must be 0 to n − 1, each
  once), each a list of finite numbers, all of one length — the `dimensions` asked, when they were; anything else
  fails the call (`ConfigError.ModelProvider`). Vertex AI's `autoTruncate` is off: a text too long fails rather
  than being searched for what it no longer says. A failed call is an error with its HTTP `status` (what the failover
  and the breaker read) and the API's message, never a key or a text.
- **Bedrock** (#1618) speaks `InvokeModel` in the dialect of the model's family. Amazon Titan Text Embeddings v2
  takes one text a request (`{ inputText, dimensions?, normalize }`; `normalize` is on unless the driver says
  `normalize: false`), so the driver sends a batch's texts one request after the other through the provider's
  gate, retries and breaker, the call charged their `inputTextTokenCount`s together; `maxBatchSize: 1` makes each
  text a call of its own, checked against the budget before it goes. Cohere Embed v3 and v4 take a
  batch's texts in one request — the driver holds no ceiling of its own: set `maxBatchSize` to what the model
  accepts, a request above it is the service's typed refusal (`input_type: "search_query" | "search_document"`, `embedding_types: ["float"]`, `truncate: "NONE"`,
  v4's `output_dimension`), the tokens read from `x-amzn-bedrock-input-token-count`. Amazon Nova's takes one
  text a request (`SINGLE_EMBEDDING`, `truncationMode: "NONE"`, `embeddingPurpose` `TEXT_RETRIEVAL` for a query,
  `GENERIC_INDEX` for a document). A text too long is the service's refusal, never a cut text; a vector of
  another length than asked is `ConfigError.ModelProvider`.
- **Azure OpenAI** (#1618) takes `…/embeddings` in the three modes of its chat driver, `input` a list of at most
  `maxBatchSize` texts, `dimensions` when asked, the tokens of `usage.prompt_tokens`.
- **Spend.** Each request is one `UsageRecord`: its input tokens (reported by OpenAI and Vertex AI; AI Studio
  reports none, so one token per three UTF-8 bytes of each text is billed) at the table's input price, or 0 USD
  with its tokens for a provider with no `cost`. A model the table does not price, or a provider priced from its
  answers (no embeddings API reports a cost), fails closed **before** the request (`ConfigError.ModelCost`;
  `model.no-price` at start and in `agboss gate check --models`). Before each request its worst case — one token
  per UTF-8 byte, at the input price — is checked against the execution's budgets: the request that would exhaust
  one is never sent (`LimitError.Budget`).
- **The service.** `deps: [Embeddings]` in a `@Rag`, a `@Tool`, an `@Action` or a service of theirs:
  `embed(model, texts, { dimensions?, taskType?, signal?, modelProvider? })`, `embedQuery(model, text)` and
  `embedDocuments(model, texts)` (Gemini's `RETRIEVAL_QUERY` / `RETRIEVAL_DOCUMENT`). Its spend joins the step's
  (or the tool call's) at once; inside a `@Rag`'s `retrieve` or `index` the knowledge base's pipeline charges it,
  once ([Knowledge-bases](Knowledge-bases)). Outside any of them it is `[spend.outside-step]`. Tests:
  `mockEmbeddings(model, deterministicHashVector(dimensions))` in `services`, and VCR cassettes record and replay
  embeddings batches.

## A custom transport: `complete(request)` (#385)

A provider that is not an OpenAI-compatible HTTP server and has no driver — a vendor's SDK, a
corporate gateway with its own authorisation — `implements ModelProviderHandler` with
`complete(request)` instead of a `driver`, and takes its services through
`deps`:

```ts file=src/model-providers/bedrock.model-provider.ts
import { Injectable, TenantContext } from "@agboss/core";
import {
  CircuitBreakerPolicy,
  ModelCost, ModelFailure, ModelProvider, ModelProviderFailureError, QueueBalancingStrategy,
  RateLimitPolicy, RetryPolicy, TRANSIENT_FAILURES,
  type ModelProviderHandler, type ModelProviderMessage, type ModelProviderRequest,
  type ModelProviderResponse, type ModelProviderToolDefinition,
} from "@agboss/core/models";
import { minutes, seconds, usd } from "@agboss/core/units";

/** What the SDK takes: the framework's plain messages and tools, the tenant, the call's signal. */
export interface BedrockInvocation {
  readonly model: string;
  readonly messages: readonly ModelProviderMessage[];
  readonly tools: readonly ModelProviderToolDefinition[];
  readonly tenantId: string;
  readonly signal: AbortSignal;
}

@Injectable()
export class BedrockSdkClient {
  async invoke(invocation: BedrockInvocation): Promise<ModelProviderResponse> {
    const response = await fetch(`https://bedrock.internal/${invocation.model}`, {
      method: "POST", body: JSON.stringify(invocation), signal: invocation.signal,
    });
    if (response.status === 429) {
      const retryAfter = seconds(Number(response.headers.get("retry-after") ?? "1"));
      throw new ModelProviderFailureError({ failure: ModelFailure.RateLimited, retryAfter });
    }
    return (await response.json()) as ModelProviderResponse; // { text, toolCalls?, usage, cost? }
  }
}

@ModelProvider({
  name: "bedrock-model-provider",
  description: "AWS Bedrock through its SDK",
  model: "bedrock/claude",                             // the model of a component that names none
  timeout: minutes(2),                                  // per attempt: request.signal aborts at it
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromPrices({
    "bedrock/claude": { inputPerMillion: usd(3), outputPerMillion: usd(15) },
  }),
  rateLimitPolicy: RateLimitPolicy.of({
    maxConcurrentCalls: 8,
    balancing: QueueBalancingStrategy.TenantRoundRobin,
  }),
  retryPolicy: RetryPolicy.exponential({
    maxAttempts: 3, initialDelay: seconds(1), maxDelay: seconds(20), jitter: true,
    retryOn: TRANSIENT_FAILURES,
  }),
  circuitBreakerPolicy: CircuitBreakerPolicy.fixed({ failureThreshold: 5, failureWindow: minutes(1), openDuration: seconds(30) }),
  deps: [BedrockSdkClient, TenantContext],              // reasoning unset: off; promptCaching unset: automatic
})
export class BedrockModelProvider implements ModelProviderHandler {
  constructor(
    private readonly bedrockSdkClient: BedrockSdkClient,
    private readonly tenantContext: TenantContext,
  ) {}

  async complete(request: ModelProviderRequest): Promise<ModelProviderResponse> {
    return this.bedrockSdkClient.invoke({
      model: request.model,
      messages: request.messages,
      tools: request.tools,
      tenantId: this.tenantContext.tenantId,            // the execution of this call
      signal: request.signal,
    });
  }
}
```

- **Trying it on a subscription.** A transport can also drive a vendor's own CLI under your own login
  (Codex, Claude, Gemini) — a demo-only example with its terms warnings:
  [Try agboss on a subscription](Try-agboss-on-a-subscription).
- **One mode.** A driver (`driver`) or a transport
  (`complete`, `deps`) — both at once do not compile (the decorator's overloads) and fail assembly
  with `[model-provider.both-modes]`; so does neither. `description`, `timeout`, `cost` and
  `retryPolicy` (`RetryPolicy.exponential(…)` and the others) are required as for HTTP;
  `reasoning` / `promptCaching` are optional — `Reasoning.off()` when unset, and for `promptCaching` the
  automatic default (below).
- **Created by the application's container**, on its first call: one instance per application, its
  `deps` injected and checked at assembly with the components' (`Consumer: "TOKEN" is not
registered …`). An injected `TenantContext` / `ExecutionContext` reads the execution of the call
  (`complete()` runs in the step's frame).
- **The request** — `ModelProviderRequest`: `model` (when a fallback serves, the model it is mapped to),
  `messages` (`ModelProviderMessage { role: ModelProviderMessageRole.System | User | Assistant | Tool,
text, toolCalls?, toolCallId? }` — text only, masked by the PII policies), `tools`
  (`ModelProviderToolDefinition { name, description, parameters }` — the agent's own tools and its
  `answer-<dto>` tools), `temperature`, `maxTokens` (always set, #1462),
  `reasoning`, `promptCaching`, `signal` (the attempt's timeout, a cancel, an exhausted budget — an
  SDK that ignores it is cut at `timeout` anyway, as a `Timeout`). No LangChain type in the contract.
- **The answer** — `ModelProviderResponse`: `text`, `toolCalls?` (`ModelProviderToolCall { id, name,
arguments }`), `usage` (`TokenUsage { inputTokens, outputTokens, cacheReadTokens,
cacheWriteTokens }`, the same type as a streamed call's `result.usage`: the rate limit's tokens, the price table's), `cost?` (exact, `costSource:
CostSource.Api`; absent → the decorator's price table), `finishReason?` (`FinishReason.Length`). An answer
  without `text` or `usage` is a `ConfigError.ModelProvider`.
- **Failures** — throw `new ModelProviderFailureError({ failure: ModelFailure.…, retryAfter?, cause? })`
  (`model.provider-failure`): the retry policy retries the failures it lists, `RateLimited` pauses
  the provider's whole queue for `retryAfter` and halves the instance's concurrency, the breaker
  counts it. Any other error is not retried and is counted by the breaker.
- **Everything else is the gateway's**, unchanged: the budgets before the call and
  `CostLedgerRepository` after it, the queue and its 429 pause, retries, the breaker (readiness
  `Degraded`) and its fallback — HTTP and transport either way —, PII masking and revealing, the
  answer tools of a DTO agent, traces, and `mockModel` in `testWith`, which answers above the provider
  (`complete()` is never called by a scripted test). Inside, the transport is a `BaseChatModel`
  adapter and every provider's calls go through one attempt runner.
- **Its lifecycle** is a component's (#385 S4): created on its first call, its `onInit` →
  `onStart` (`implements OnInit, OnStart, OnStop, OnDestroy`) — and those of the dependencies
  created with it — run, awaited, before that call's `complete()`. Concurrent first calls share one
  creation, so the hooks run once. A failing hook fails that call with the same error a start gives
  (`[di.hook-failed] BedrockModelProvider.onStart failed: …`, the hook's error as `cause`); the
  next call tries again. At `app.close()` a created transport gets `onStop` and `onDestroy` in the
  usual order (dependants first); a transport never called gets no hook.
- **`capabilities(model, connection)`** is optional on a transport: given, it is checked at start
  like an HTTP provider's (the instance created for it); absent, its models' settings are not checked
  — `agboss gate check --models` never creates a transport.
- `agboss describe` prints `bedrock-model-provider → BedrockModelProvider (listed in @Application
providers) · transport: BedrockModelProvider.complete()` and each
  `model: bedrock/claude → bedrock-model-provider`; the transport providers (name, class)
  are part of `configHash` — only where there is one.

## Register them in the application

A provider is named by the **cascade** `Component.modelProvider ?? Workflow.modelProvider ??
Application.modelProvider`: `@Agent`, a model `@Router`, `@Arbiter`, `@InputGuardrail` /
`@OutputGuardrail`, `@ChannelInterpreter`, a `@Memory`'s compaction, a `@PiiPolicy` (its `model`),
`@Workflow` and `@Application` take `modelProvider`. A provider the cascade names is part of the
application even when it is not in `providers`. No provider anywhere in a component's cascade is
`[model.missing-provider]` at assembly — there is no implicit one, in a test either
(`TestModelProvider`, [Testing](Testing)).

<!-- snippet-context
import { Workflow, WorkflowFinish, WorkflowStart, onStart, Ttl } from "@agboss/core";
import { days } from "@agboss/core/units";
import { WorkflowStartTextDto } from "@agboss/core/dto";
@WorkflowStart({ name: "chat-workflow-start", description: "A message", input: WorkflowStartTextDto })
export class ChatWorkflowStart {}
@WorkflowFinish({ name: "chat-workflow-finish", description: "The message", output: WorkflowStartTextDto })
export class ChatWorkflowFinish {}
@Workflow({
  name: "job-scout-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(ChatWorkflowStart)
      .toFinish(ChatWorkflowFinish),
  ],
})
export class JobScout {}
// @snippet
-->

```ts file=src/job-scout.application.ts
import { Application } from "@agboss/core";
import { OpenRouterModelProvider } from "./model-providers/openrouter.model-provider.js";

@Application({
  name: "job-scout-application",
  version: "1.0.0",
  workflows: [JobScout],
  modelProvider: OpenRouterModelProvider, // every chat model that names no provider of its own
  providers: [OpenRouterModelProvider],
})
export class JobScoutApplication {}
```

- A router or an arbiter on a **decision model** names its own provider (`modelProvider:
DecisionsModelProvider`, a provider with a `DecisionsDriver`); a chat provider does not serve it
  (`[model.incompatible-provider]`).
- Providers are infrastructure, listed only in `@Application({ providers })`: one in a workflow's
  `providers` fails assembly with `[di.infrastructure-in-workflow]`. They are not created by the
  container — nothing injects a provider (a component that needs a decision injects `DecisionModel`,
  [Routers](Routers#the-router-engine-and-decisionmodel)).
- [`08-job-scout`](https://github.com/agbossjs/agboss-examples/tree/main/08-job-scout) (agbossjs/agboss-examples): `src/model-providers/openrouter.model-provider.ts`,
  named in `job-scout.application.ts`; `agboss create` generates the same.

### The name

The name is optional and kebab-case (`[name.not-kebab-case]` at the application's assembly; left out, it
is the class name in kebab-case). It keys the provider's shared state (its slots, windows, pause and
breaker in `RateLimitRepository`) and appears in logs and `agboss describe`.

## The model cascade (#1313)

A provider owns the model names of its own — `model`, or `models`, a map of role names (`default`,
`fast`) to the vendor's names — and a component reaches it by `modelProvider`, never by a model's name:

<!-- snippet-context
import { env, secret } from "@agboss/core";
import { CircuitBreakerPolicy, ModelCost, ModelProvider, OpenAiCompatibleDriver } from "@agboss/core/models";
import { minutes, seconds } from "@agboss/core/units";
-->

```ts
@ModelProvider({
  driver: OpenAiCompatibleDriver({
    baseUrl: env("LLM_BASE_URL"), // OpenAI, LiteLLM, vLLM, Ollama, Groq, DeepSeek, …
    apiKey: secret.optional("LLM_API_KEY"), // optional for a local server
    headers: { "x-tenant": "acme" }, // text, env(…) or secret(…)
  }),
  timeout: minutes(2),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromResponse(),
  circuitBreakerPolicy: CircuitBreakerPolicy.fixed({ failureThreshold: 5, failureWindow: minutes(1), openDuration: seconds(30) }),
  models: { default: "gpt-4.1", fast: "gpt-4.1-mini" }, // or model: "gpt-4.1"
})
export class AppChatModels {}

// @Application({ …, modelProvider: AppChatModels, providers: [AppChatModels] })
```

- **The cascade:** `Component.modelProvider ?? Workflow.modelProvider ?? Application.modelProvider` —
  `@Agent`, a model `@Router`, `@Arbiter`, `@InputGuardrail` / `@OutputGuardrail`, `@ChannelInterpreter`
  and `@PiiPolicy` (its `model`), `@Workflow` and `@Application` take `modelProvider`. A provider the cascade names is part
  of the application even when it is not in `providers`, and the provider rules (`timeout`, prices,
  breaker, mode) check it exactly like a listed one, wherever it is named; `agboss describe` lists it as
  "named by modelProvider".
- **Roles:** a component's `model: "fast"` is the vendor's name `models.fast` maps to; a name that is
  no role goes to the server as written.
- **The default model:** a component that names no `model` (an `@Arbiter` and a `@ChannelInterpreter`
  may leave it out) takes, in this order: its profile's override, its own `model`,
  `@Workflow({ defaults: { models: { model } } })`, `@Application({ defaults: { models: { model } } })`,
  the provider's `model`, the provider's `models.default`. A level's `defaults.models.model` applies
  only when the component resolves to that level's provider (the workflow's own, else the
  application's; the application's): a component that names another provider skips it, so `"fast"` on
  the application never names a model of a provider that has no such role. A component that names
  `model: "default"` asks for the provider's default role, not for the levels'.
- **What a model is** is said by its provider's driver (chat or decisions), not by its name:
  `ModelKind.Chat` / `ModelKind.Decisions`.
- **Rules:** `[model.missing-provider]` (no provider in the cascade, or the named one is not listed),
  `[model.incompatible-provider]` (a chat model on a decisions driver, or the reverse), `[model.missing]`
  (no model named and the provider has neither `model` nor `models.default`).

## Cost

- `ModelCost.fromResponse()` — the provider reports each call's cost in its answer (`usage.cost`),
  recorded as `costSource: CostSource.Api`.
- `ModelCost.fromPrices({ "<model>": { inputPerMillion: usd(…), outputPerMillion: usd(…), cacheReadPerMillion?: usd(…), cacheWritePerMillion?: usd(…) } })`
  — tokens × the table (`CostSource.PriceTable`); a model it does not price → `model.no-price` at startup.
- Caching for an hour (`CacheRetention.OneHour`) needs `cacheWrite1hPerMillion: usd(…)` in the table: a provider, or a
  fallback of it, that can write such entries and does not price them is `model.no-price` at startup, naming the field.
  The table is checked at startup even when the provider also reports its cost, as OpenRouter does: name
  `cacheWrite1hPerMillion` there too, or use the reported cost alone. A provider that does not state its models'
  capabilities is not checked at startup: a call that reports one-hour writes with no price for them fails when it is
  made, its tokens recorded as unpriced.
- The reported cost always comes first, then the provider's table; a component has no price of its own. A call with
  neither fails (`ConfigError.Component`) — an unaccounted call is never silently free. Limits per run and
  per day ([FinOps](FinOps)) use these costs.

## Reasoning

`Reasoning.on({ budget: { tokens }, effort? })` or `Reasoning.on({ effort })`, with
`ReasoningEffort.Minimal | Low | Medium | High | ExtraHigh`, · `Reasoning.off()`. Thinking has a bound (`[limits.reasoning-unbounded]` when
neither is given): a budget is counted on top of `maxTokens`; an effort alone is for a model whose `maxTokens` already holds the thinking and the answer.
There is no `Reasoning.modelDecides()` (#1462).

Required on the provider; a component overrides it with `reasoning: Reasoning.…` on `@Agent` /
`@Workflow({ defaults: { models: { reasoning } } })` (#269: only `Reasoning` values, no string
forms). Unset on the component = the provider's.

## Prompt caching

`PromptCaching.on({ retention: CacheRetention.FiveMinutes | OneHour | OneDay, cachedParts: [CachedPart.SystemPrompt | Tools | History], key? })`
· `PromptCaching.off()`. A provider that sets none caches opportunistically: the system prompt, the tools and the
history at `FiveMinutes` wherever the model supports it, none where it does not — and, unlike an explicit
`PromptCaching.on`, which the startup check refuses where the model cannot honour it. Where the model caches automatically (OpenAI, Kimi, DeepSeek…) nothing is
marked; Anthropic and Google models get `cache_control` after the stable prefix (the system prompt,
which ends the tools + system prefix) and at the previous turn's end (history as a growing prefix),
with `ttl: "1h"` for `OneHour`; OpenAI's dialect sends `prompt_cache_key` and
`prompt_cache_retention: "24h"`. A component overrides it with `cache` until #152 (`true` = the
provider's, `false` = off, or a `PromptCaching` value).

## Retry, rate limit and circuit breaker

Three policies of a provider, each with one duty — all app-wide, since the provider is:

| Policy                 | Its duty                                                                               |
| ---------------------- | -------------------------------------------------------------------------------------- |
| `retryPolicy`          | retries **this** call: attempts and backoff — the only place backoff is set            |
| `rateLimitPolicy`      | how many calls go to the provider, and how **everyone** slows down after a 429         |
| `circuitBreakerPolicy` | stops calling a provider that is down for a while (unchanged by #266, its state moved) |

Next to them, `@Workflow({ executionLimits: { maxConcurrency } })` (#264) governs an execution tree's
structure and cost; `rateLimitPolicy` governs the provider API's capacity.

### `retryPolicy`

- `RetryPolicy.exponential({ maxAttempts, initialDelay, maxDelay, jitter, retryOn })` ·
  `RetryPolicy.fixed({ maxAttempts, delay, retryOn })` — every field
  required (omit `retryPolicy` for no retries), delays with units (`seconds()`, `minutes()`: a bare number does not compile). Only the
  listed `ModelFailure`s (`Timeout`, `RateLimited`, `ServerError`, `NetworkError`) are retried; a
  client error (4xx) is the answer. `jitter` makes each wait a random point of its upper half.
- A cancel (the call's signal, or `app.cancel`) ends the wait at once, however long: no attempt follows and no fallback
  is asked. The circuit breaker counts the failure that led to the wait, once.
- `Retry-After` is honoured; one longer than the policy's longest wait (`maxDelay`, or `delay`) ends
  the retries with the provider's answer — never an early retry, never an unbounded wait.
- Retries are one call with one answer. An attempt its provider billed before it failed (a 2xx whose body broke off) is
  a usage record of its own, an estimate; any other failed attempt costs nothing. A wait between attempts **holds no
  `maxConcurrentCalls` slot**: the slot is released when an attempt ends and taken again before the
  next one, which queues on equal terms — a sleeping retry never blocks other executions.
- Timeouts and retries are the provider's — LangChain's own retries are off.

### `rateLimitPolicy`

`RateLimitPolicy.of({ maxConcurrentCalls?, perMinute?: { calls?, tokens? }, balancing?, shadowShedding? })` — at
least one limit, each a whole number ≥ 1; `ConfigError.RateLimitPolicy` otherwise. **Without it there is
no limit**, as before #266.

- **One limit for the whole application**: every execution, tenant, parallel branch and instance
  shares it. Its state — the `maxConcurrentCalls` slots (leases, renewed while a call runs, free
  again after a minute if an instance dies), the per-minute windows and the pause after a 429 — is
  in the application's `RateLimitRepository` ([Several instances](Several-instances)): with
  a shared storage (`SqliteDriver` on one file, or your own over Redis) it holds on every instance at once.
- **A call without room waits**, in this order: the provider's tenant-fair queue → the pause → the
  per-minute tokens → a slot → the per-minute calls → the attempt's `timeout` starts → the call →
  its real usage counted → the slot released (when the answer has been read to its end). The wait
  is ended by the execution's signal — `app.cancel` (`ExecutionCancelledError`) or the caller's own
  `signal` — and the call never reaches the provider. Waiting never counts toward the attempt's
  `timeout`.
- **A shadow experiment's call never waits** (#1665, [ADR-0048](ADR-0048-Online-experiments-auto-rollback-and-build-pinned-canaries)):
  it is let in while fewer than `shadowShedding.atConcurrency` (default `0.8`) of the slots are held and at least
  `shadowShedding.belowHeadroom` (default `0.2`) of a per-minute limit is left; otherwise, at its first 429 or while the breaker
  is not closed, it fails with `model.shadow-shed` — no retry, no fallback, no pause of the live queue, the breaker not told.
- **A streamed answer has a ceiling in total** (#1462): `timeout` is only the longest silence between two
  chunks, so a provider that trickles a chunk every few seconds would run for hours. `maxStreamDuration`
  (required on a chat driver or a transport; a `DecisionsDriver` provider takes none, it does not stream) is the whole answer's wall-clock ceiling per attempt, counted from the request: past it the
  stream fails as a `ModelFailure.Timeout` (text is already out, so it is not retried), the provider's
  connection is closed and the breaker counts a failure. A transport provider's `stream()` is bound the same way.
- **`perMinute`**: calls are counted when they start; tokens from the real usage after each call
  (`usage.total_tokens`; for Anthropic and Bedrock the input, the cache reads and writes and the output), and a
  call starts only while the window's tokens are below the limit — calls
  already in flight may overshoot a little, like budgets.
- **Fairness (`balancing`, `QueueBalancingStrategy`)** — how a free slot is shared between the
  tenants waiting for one (every call has a `tenantId`, `"default"` in a single-tenant application):
  - `TenantRoundRobin` (default) — round-robin between waiting tenants, FIFO inside one: one tenant's
    50-item launch does not hold up another tenant's single call until the batch is done;
  - `TenantLeastInFlight` — the waiting tenant with the fewest calls in flight;
  - `TenantWeighted` — round-robin where a tenant gets up to its weight in slots per round; the
    weight is the policy's own `tenantWeight: (tenant) => tenant.plan === "enterprise" ? 3 : 1`
    (an integer from 1; required with `TenantWeighted`, and allowed only with it);
  - `Fifo` — one queue in arrival order.

  Fairness is **per instance**: the queue is in-process, and between instances a slot goes to
  whoever takes the lease first. A cancelled waiter leaves its queue at once.

- **On a 429** the provider's **whole queue pauses** for `Retry-After` (else the retry policy's next
  delay) — on every instance, the pause being in `RateLimitRepository`; a later pause already set is
  kept. Then the instance that saw it **halves** its effective `maxConcurrentCalls` (at least one)
  and grows it back **by one a minute** without a 429 (AIMD — additive increase, multiplicative
  decrease; no setting, once per pause). The lowered level is per instance; the hard caps
  (`maxConcurrentCalls`, `perMinute`) are shared.
- Every wait, pause and AIMD step runs on the application's `Clock` — tests move them with
  `clock.advance(…)`.

**Recommended starting points** — set the limits from your provider plan's documented limits,
keeping some headroom (about 80 %) for other clients of the same key:

| Plan                                       | `maxConcurrentCalls`                  | `perMinute`                               |
| ------------------------------------------ | ------------------------------------- | ----------------------------------------- |
| a free or trial key                        | 2                                     | `{ calls: 20 }`                           |
| a small paid plan (requests per minute)    | 8                                     | `{ calls: 120 }`                          |
| a plan with requests and tokens per minute | the plan's concurrency, else RPM ÷ 30 | `{ calls: RPM × 0.8, tokens: TPM × 0.8 }` |
| a local server (one GPU)                   | its batch size                        | —                                         |

### `circuitBreakerPolicy` and `fallback`

- `CircuitBreakerPolicy.fixed({ failureThreshold, failureWindow, openDuration, halfOpenProbes? })`:
  that many failed calls within `failureWindow` open the breaker for `openDuration`.
  `CircuitBreakerPolicy.exponential({ failureThreshold, failureWindow, initialOpenDuration,
maxOpenDuration, jitter, halfOpenProbes? })`: each open in a row lasts twice as long as the one
  before, up to `maxOpenDuration`. While it is open, calls fail fast with `ModelCallError`
  `model.circuit-open` — or go to the provider's `fallback`.
- **Half-open**: after an open, `halfOpenProbes` (default 1) calls at a time go through to try the
  provider. A success closes the breaker; a failure opens it again (longer, with `exponential`). The
  other calls are refused (or fall back) until the probes report.
- Its state — the failures in the window, the open pause, the opens in a row, the probe slots — is in
  the application's `RateLimitRepository` (#265 S52) as windows and pauses, so a breaker opened on
  one instance is open on every instance; its time is the application's `Clock`.
- **`fallback`** (on `@ModelProvider`, not in the policy): `fallback: BackupProvider`, or
  `{ provider: BackupProvider, models: { "primary/model": "backup/model" } }`. It answers when the
  breaker is open (or half-open with every probe taken) and when a call failed after its retries —
  a timeout, a 429, a 5xx, a broken connection, a refused key (401, 403; on AWS an `UnrecognizedClientException`,
  `InvalidSignatureException` or `ExpiredTokenException`, never an `AccessDeniedException`), an unknown model or
  endpoint (404), a used-up quota (402). Never on a caller's cancel, on an input the model cannot
  take, or on a request the provider refused as wrong (400, 422). It chains: the fallback may name its
  own (`A → B → C`); the hops are tried in order and the last one's error is the call's when none
  answers. Each hop is asked for the model its `models` entry names for the primary's, else the
  same role (`default`, `fast`) of its own `models`, else the same name; it keeps its own reasoning,
  caching, price and base URL. The call is recorded under the provider that answered (`provider` on
  the usage and the cost line), at that provider's price — never twice. An attested build seals the chain
  ([ADR-0042](ADR-0042-A-build-is-a-manifest-that-start-verifies)): an answer of a hop it seals is no
  `[model.snapshot-mismatch]`, whatever `modelSnapshot` the slot itself names. A hop named by an alias is
  `[model.unpinned-alias]` as the slot's own model is.
- Checked at start and by `agboss gate check --models`: every hop serves the model it is asked for, lists
  it (`model.unknown-model`) and prices it (`model.fallback-no-price`); a cycle is
  `[model-provider.fallback-cycle]`, a fallback of the other kind (chat ↔ decisions)
  `[model.incompatible-fallback-provider]`.
- An open or half-open breaker makes readiness `Degraded`, never `Unhealthy`: the instance stays in
  rotation while its fallback serves.
- **Optional** (#1313): a provider without it has no breaker — its calls are never refused for a failing
  provider.

## Streaming (#1005)

What `onStream` hears depends on the provider kind:

- **HTTP providers** (OpenRouter, any OpenAI-compatible server) stream the agent's answer token by
  token. The call goes out as a server-sent stream (`stream: true`, `stream_options.include_usage`)
  only for the agent's own answering call in a run that has `onStream`; every other call, and every
  run without `onStream`, is a plain call. An agent whose text is held back (a blocking output
  check) is a plain call too. Usage, cost and budgets are exactly a plain call's: `usage.cost`, the
  host that served the call (`servedBy`, kept when only early chunks name it) and `finish_reason`
  survive the chunks. Empty tokens are not events.
- **A failed stream is never a success.** An `{error}` inside the HTTP 200, or a cut, before the
  first text is a failed attempt: it is retried under `retryPolicy`, a 429 pauses the provider like a
  429 status. A cut is a `ModelFailure.NetworkError`, which `TRANSIENT_FAILURES` does not list: add it
  to `retryOn` to retry it. After text went out the call is not retried: it fails and counts once in
  the `circuitBreakerPolicy` breaker, which is told at the end of the stream (not at its headers). A
  stream that ends without `[DONE]` or a finish fails; a caller's abort is neither.
- **A server that ignores `stream: true`** and answers a plain JSON completion (some self-hosted
  servers and proxies do) is read as that completion: one delta, the plain call's output, usage,
  cost and finish reason (#1049). A streamed answer that is neither a stream nor a completion (an
  empty body, another content type, an `{error}` inside the 200) fails that call like any other
  failed call — retried under the retry policy, counted by the breaker — never as a configuration
  error.
- **Transport providers** (`complete()`, #385) stream the whole answer as one delta at the end,
  unless the class has `stream(request)` (#1011): it returns a `ModelProviderStream` — `{ textStream:
AsyncIterable<string>, result: Promise<ModelProviderStreamResult> }`, where `result` is
  `{ usage: TokenUsage, cost?, finishReason? }` (#1311), what `complete()`'s answer holds beside its
  text. Each chunk is a `StreamEventKind.TextDelta`; the call's usage, cost and budgets are a plain
  call's. `result` must settle when the stream ends, fails or is aborted — after a failure, with
  what the call used so far (the provider's rate-limit window counts it, and so do the cost ledger
  and every budget: a stream that fails mid-way is charged what it used — the provider's usage, else
  counted from the chunks that came, unpriced tokens when it has no price); one that never settles
  within the provider's `timeout` is a `ModelFailure.Timeout`. A `result` that settles to anything
  but `{ usage: { inputTokens, outputTokens }, … }` fails the call as the project's bug, never as
  a call of zero tokens.
- **A fallback model** streams like the primary. A primary that dies with its breaker open is
  answered by the fallback from the start inside the same stream: before any text transparently,
  after text with a `StreamEventKind.Discarded` event (`StreamDiscardReason.StreamBroken`) first.
  The chain is tried in order as a plain call's is: a hop that is down, or whose stream is cut, is followed by the
  next one the same way, and what each spent is recorded under it.
- `agboss run` prints the answer from the result when nothing streamed.

## Fail fast: settings must fit their models

At **every startup** (with the production gateway) and with **`agboss gate check --models`** ([CLI](CLI),
part of `make check` for flow-patterns, `npm run check:models` — every model of **every workflow of the application** the
workflow is in, each key prefixed with its workflow when there are several), every model use is checked against what its provider says the
model supports (OpenRouter: its public model list — parameters, reasoning efforts, mandatory
reasoning, cache pricing; Jev: its known models). **All problems at once**, each with the setting's
key, the value, the model and what the model supports:

```
ConfigError.ModelSettings: 2 model setting(s) do not fit their models
  model.unsupported-setting  agents.scout-agent.thinking = on(effort high, budget 4000 tokens) — model moonshotai/kimi-k2.6: efforts minimal, low, medium, high, xhigh; budget yes; effort with budget no
  model.unknown-model  routers.main = typesafe/jev-1.4 — model typesafe/jev-1.4: decisions-model-provider does not list it
```

Codes: `model.unsupported-setting` (reasoning form, cache retention or parts, `temperature`,
`max_tokens`), `model.unknown-model`, `model.no-price`, `model.no-matching-endpoint` (`--models`
only: a pinned host or quantization, above). **Nothing is substituted** — not the nearest effort, not the nearest
retention, not "budget instead of both". Caching "where supported" on a model without caching is
simply none.

The startup log (`app.models`, printed by `agboss chat`) shows each use's provider, reasoning and
caching — `(inherited from <provider>)` when the component sets none — and the cost source.

## Wire form

`toWireRequest` is the one place a request body is finalised: the provider's request fields, the
reasoning and caching fields in its dialect, cache markers, tools sorted by name (their JSON Schemas
without `$schema`). Jev routes and LLM-router options are sent sorted by name too, and agent and
router prompts are normalised at load (BOM, edge blank lines, NFC) and sent as loaded — declaration
order and file encoding change neither the request nor its fingerprint (#125).

## Tests

Tests never reach a provider: `testWith` scripts every model ([Testing](Testing)); a scripted answer
on a model without a price reports its cost the way a provider would. Provider code is tested with a
stub `fetch` (the internal build path's `providerFetch`, `@agboss/core/internal`). Scripted models answer above the
providers, so `rateLimitPolicy` and the breaker do not slow a `testWith` test down.

## Input kinds and parts (#899)

`ModelCapabilities.inputs` says which kinds a model takes (`text`, `image`, `file`, `audio`, `video`;
OpenRouter's `input_modalities`, the decision models' own). A transport provider's `ModelProviderMessage`
carries `parts` (images, PDFs, audio, video as base64) beside its `text`, and throws `ModelProviderInputError`
for one it cannot take: `model.unsupported-input`, never retried and never counted by the circuit breaker. See
[Files for models](Files-for-models).
