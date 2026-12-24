---
section: Fixed
issue: 1691
---

**Model metrics count every call, and label what it is for** (#1691, #1612): `agboss.instance.models.calls`, `.call.duration`
and `.ttft` now count the calls of a tools-bound chat model on every driver (Bedrock, Azure, Gemini, transport and
lazy models built a new, unmetered instance in `bindTools`, and an agent's every call goes through it). A judge, a
router, an arbiter, a compaction, a PII model detector, a reranker, a channel interpreter and the file transcriber and
redactor are labelled with their own `operation` (`judge`, `router`, `arbiter`, `compaction`, `pii-policy`, `reranker`,
`channel-interpreter`, `file-transcriber`, `file-redactor`) instead of `agent`. A decision's priced usage (a jev router,
a decision-model judge or guardrail, `DecisionModel.decide`), a billed answer that was no valid decision included, now
reaches `agboss.instance.models.tokens` and `.spend`, once. Without a `tracerProvider`, two calls of one name in one
step (two outbound calls to one API) no longer share a span id, so their `traceparent` headers differ.
