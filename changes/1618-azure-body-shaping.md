---
section: Changed
issue: 1618
---

**Azure OpenAI's and Bedrock's request bodies follow the use's settings, never a model's name** (#1618, review 0.1.4): no table of
model families decides what an Azure model is sent. `Reasoning.on({ effort })` sends `reasoning_effort` with
`max_completion_tokens` and no `temperature` (a budget is refused, Azure takes an effort); reasoning off sends
`max_completion_tokens` — `max_tokens` in `foundry` mode — and a `temperature` only when a component, its workflow
or its application sets one. On Bedrock a thinking budget is sent to any model as
`additionalModelRequestFields.thinking`, an effort to any model as Converse's own `outputConfig.effort` in its own
word (Nova's was `additionalModelRequestFields.reasoningConfig`, Claude's was refused), either with no `temperature`.
A temperature set nowhere is now unset through the cascade: Azure and Bedrock send none, every other provider still
sends 0 for it, as before. `agboss describe`, the build manifest and the traces' `ls_temperature` tell what is sent:
`temperature unset` where none is — also beside reasoning on Azure, Bedrock and Anthropic, which are sent none even
when one is set. A model that refuses what it is sent answers with the typed `AzureError` or `BedrockError` of status 400.
Migration: an Azure or Bedrock use that relied on the built-in temperature 0 sets `temperature: 0` (or
`defaults.models.temperature`).

**No credentials at all is a configuration error** (#1618, review 0.1.4): a `BedrockDriver` (or
`BedrockEmbeddingsDriver`) whose `auth` was left out, on a host with no cloud workload's credential variables, whose
instance metadata service never answered in the process and does not answer now, fails with
`ConfigError.CredentialsUnavailable` — never a failover to the fallback — and says so once in the framework's log
(`model-provider.credentials-unavailable`). An explicit `AwsAuth.iam()`, a workload hint or a metadata service that
answered once keeps that silence an outage that fails over.
