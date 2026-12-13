---
section: Added
issue: 1517
---

**`AnthropicDriver`: Anthropic's own API, with no SDK** (#1517): `AnthropicDriver({ apiKey: secret("ANTHROPIC_API_KEY"), baseUrl?, anthropicVersion?, betas?, headers? })`
speaks `POST /v1/messages` (JSON and server-sent events) and `GET /v1/models` over the provider's connection, so
every call runs under its timeout, retry policy, rate limit and breaker. What the OpenAI-compatible shims lose it
keeps: up to four automatic `cache_control` breakpoints under `PromptCaching.on()` (the last tool, the system
prompt, the last two turns; `ttl: "1h"` for `CacheRetention.OneHour`), `thinking` blocks with their signatures
across a tool loop (stripped when a `fallback` of another dialect takes the conversation over), native image and
PDF blocks, and the served model (`message.model`) for the snapshot guard. `Reasoning.on({ budget })` sends
`thinking: { type: "enabled", budget_tokens }` with `max_tokens = maxTokens + budget.tokens`; `Reasoning.on({ effort })`
sends `thinking: { type: "adaptive" }` and `output_config.effort` (`xhigh` is the API's `max`). `TokenUsage.inputTokens`
counts the cached tokens (`input_tokens + cache_read + cache_creation`), a stream that fails mid-way charges what
`message_start` reported, and `ModelPrice.cacheWrite1hPerMillion` prices the one-hour cache writes (a call that wrote
to the one-hour cache with no such price fails closed). The stream guard and the provider's `perMinute.tokens`
read Anthropic's events and usage. Fail-closed readings: `Reasoning.on` with a budget and an effort together is refused
(the API takes one), a budget under 1024 tokens is refused, a call that wrote to the one-hour cache with no
`cacheWrite1hPerMillion` fails instead of pricing it as a five-minute write, and a tool turn another provider began
(a fallback took over mid-turn, so there is no signed thinking block to continue) goes on without thinking and with
`max_tokens = maxTokens`; no `temperature` is sent beside thinking, which the API does not take. No migration.
