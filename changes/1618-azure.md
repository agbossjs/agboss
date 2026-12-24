---
section: Added
issue: 1618
---

**Zero-SDK Azure OpenAI drivers** (#1618): `AzureOpenAIDriver` — Chat Completions and SSE over the provider's
connection with no `openai` or `@azure/*` SDK, authenticated by `AzureAuth.apiKey(...)` or `AzureAuth.entraId()` (a
bearer renewed single-flight, and a request refused with `401` retried once on a fresh token — a 401 so renewed is not
counted by the breaker; a driver header that differs from the auth header only in case is replaced by it). Three addressing modes:
`deployments` (the default, with a `deployments` map from a canonical model name such as `"o4-mini"` to the
resource's deployment name), `v1` and `foundry`. No table of model families refuses a model or a setting at start:
Azure says what a model takes, its refusal an `AzureError` of status 400. A reasoning effort is sent to any model as
`reasoning_effort` with `max_completion_tokens` and no `temperature`; Azure's prompt-filter chunk is
skipped, `content_filter` is the finish reason it means, and cached input tokens are counted exactly.
`AzureOpenAIEmbeddingsDriver` embeds in the same three modes. Tokens come over the connection's raw transport
(never the model's retries or breaker); the endpoint must be `https:` (or `http:` to this machine) and no redirect
is followed; an api key a header cannot carry is refused by name. No migration.
An error event's code is the status it means (a rate limit a 429, a content filter or a bad request a 400); `foundry`
mode defaults to `2024-05-01-preview`; a missing api key is said to be missing; the endpoint may carry no query or
fragment; answers are read within a bound. The endpoint may hold no `?` or `#`, not even a bare one, and the provider's fetch reads an answer no further than
64 MiB.
