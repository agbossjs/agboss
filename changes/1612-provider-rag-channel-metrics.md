---
section: Added
issue: 1612
---

**Model, knowledge-base and channel metrics, and the artifacts of an application's metrics** (#1612): an application
with a `meterProvider` now counts its model and embedding calls (`agboss.instance.models.*`: calls with outcome,
duration, time to the first token of a streamed call, billed tokens by kind, USD, the provider gate's queue and
429 throttles, the breaker's transitions and — as a state set read from the shared store,
`agboss.cluster.models.circuit.state` — its state, fallbacks), `@Rag` retrievals and `@RagReranker` runs
(`agboss.instance.rag.*`) and the outbound calls to a `@Channel` (`agboss.instance.channels.*`); the `model` label is
bounded by the application's own models (`other` otherwise). `reportChannelInbound(app, …)` lets a channel's webhook,
socket or bot poll count what it received. `agboss observability generate | check` writes and verifies, offline, an
OpenTelemetry Collector config, Prometheus rules (every cluster gauge with `max`) and a Grafana dashboard made of what
the application declares and the metric catalog.
