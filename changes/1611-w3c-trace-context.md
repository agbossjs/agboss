---
section: Added
issue: 1611
---

**W3C `traceparent` and span links across queues, pauses, takeovers, A2A and MCP** (#1611): a mesh call now
carries the calling step's real `traceparent` and `tracestate` (the active OpenTelemetry span's with a
`tracerProvider`, one derived from the tree and the step without) over A2A headers and MCP `_meta`, instead
of a made-up id. A receiver continues the trace of a verified `@Mesh` peer as its remote parent;
any other caller is linked to (`agboss.link.kind = "external-caller"`, its `tracestate` dropped) and the
execution starts a trace of its own, unless the listener sets `trustIncomingTraceContext: true`
(`a2aHttpListener`, `mcpHttpListener`; behind a proxy that sanitizes the header). A child queued with
`AnyWorker`, `OtherWorker` or `IsolatedWorker` continues its launching step's trace on the worker and carries a
`queued-child` link (`agboss.queue.placement`, `agboss.queue.wait_ms`). A pause records the `traceparent` of the
step that paused (`PauseRecord.traceparent`, kept in the existing JSON, no migration); `app.resume` starts a
trace of its own (or continues `ResumeOptions.traceContext`, the trace of an inbound webhook) with a
`pause-resume` link to it (`agboss.pause.key`, `agboss.pause.wait_ms`), and a pass that takes an execution
over after a crash or a stop links to the last span the lost pass got to (`lease-takeover`;
`ExecutionState.lastPassTraceparent`, the hex only). A `traceparent` that is malformed is ignored, never an
error; no `tracestate` is stored beyond the queued child's run and in memory. No migration: a run, a pause or a checkpoint
written before has none of the new fields and runs as before.
