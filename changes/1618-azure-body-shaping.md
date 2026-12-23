---
section: Changed
issue: 1618
---

**Azure OpenAI's request body follows the use's settings, never a model's name** (#1618, review 0.1.4): no table of
model families decides what an Azure model is sent. `Reasoning.on({ effort })` sends `reasoning_effort` with
`max_completion_tokens` and no `temperature` (a budget is refused, Azure takes an effort); reasoning off sends
`max_completion_tokens` — `max_tokens` in `foundry` mode — and a `temperature` only when a component, its workflow
or its application sets one. A temperature set nowhere is now unset through the cascade: every other provider still
sends 0 for it, as before; `agboss describe` and the build manifest tell which (`temperature unset` on Azure). A model that refuses what it is sent answers with the typed `AzureError` of status 400.
Migration: an Azure use that relied on the built-in temperature 0 sets `temperature: 0` (or `defaults.models.temperature`).

**No credentials at all is a configuration error** (#1618, review 0.1.4): a `BedrockDriver` (or
`BedrockEmbeddingsDriver`) whose `auth` was left out, on a host with no cloud workload's credential variables, whose
instance metadata service never answered in the process and does not answer now, fails with
`ConfigError.CredentialsUnavailable` — never a failover to the fallback — and says so once in the framework's log
(`model-provider.credentials-unavailable`). An explicit `AwsAuth.iam()`, a workload hint or a metadata service that
answered once keeps that silence an outage that fails over.
