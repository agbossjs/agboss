---
section: Added
issue: 1518
---

**`GeminiDriver` and `VertexGeminiDriver`: Gemini's own API, on no SDK** (#1518): `GeminiDriver({ apiKey,
baseUrl?, headers? })` speaks Google AI Studio and `VertexGeminiDriver({ project, location, credentials,
tokenUrl?, headers? })` the same wire on Vertex AI (a region or `global`), authenticated by a
service-account key exchanged for an OAuth2 token with an RS256 assertion signed by `node:crypto` — no
`@google/genai`, no `google-auth-library`, nothing read from the machine's own credentials. Tool calls
(with Gemini 3's `thoughtSignature` kept on the call for the model that signed it), `Reasoning.on({ budget })`
as `thinkingBudget` and `Reasoning.on({ effort })` as `thinkingLevel`, images, PDFs, audio and video as
`inlineData`, a JSON-schema `response_format` as `responseJsonSchema`, streamed and plain calls, the observed
`modelVersion` for the sealed `modelSnapshot`, and exact usage: the thinking tokens are billed as output
(`candidatesTokenCount + thoughtsTokenCount`) and the cached ones read from `cachedContentTokenCount`.
The token is refreshed single-flight on the runtime clock; a malformed key fails the start and
`agboss gate check --models` without showing any of it. The streamed-answer guard now reads Gemini's events
(a candidate's `finishReason` ends them, an `{ error }` is classified by Google's status word), the
provider's token rate limit reads `totalTokenCount`, and `PromptCaching.on(…)` set on purpose on a model
that has no caching to set is now `model.unsupported-setting` (the provider's automatic caching stays
silent). No migration.
