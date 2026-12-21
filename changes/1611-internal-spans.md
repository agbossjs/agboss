---
section: Added
issue: 1611
---

**Spans for the calls that are no LangChain run, the active OpenTelemetry span in components, and the trace of a takeover** (#1611):
a decision (`decide`, a router's `routeTo`), a batch of embeddings, a channel's `send` and `poll`, a `@ChannelInterpreter`'s
reading, the PII detection model, a file's transcription or redaction and every attempt of `Idempotency.sendOnce` is now a
span of the step it is made in, masked by the whole workflow chain's `@PiiPolicy` policies before it reaches the
`tracerProvider` (a text only after its mask, `MASK_FAILED` when the mask fails; the detector's span holds the policy, the
kinds and the length of its text, never the text; a file's span its media type and size, never its bytes). Inside a
step, `trace.getActiveSpan()` is the step's span, so a component's own calls and the libraries an OpenTelemetry SDK
instruments nest under it. `OutboundCall` has `traceparent` and `traceHeaders` (`{ traceparent, tracestate? }`): send them with
the request and the other system's trace joins the `outbound.<target>.<operation>` client span. A follow-up of an A2A task links
the previous turn's last span (`a2a-previous-turn`); a queued child continued after a pause is a child of the resumed
parent's span, linked to its own pause; the `lease-takeover` link says why and under which token the execution was taken over
(`agboss.lease.reason`, `agboss.lease.token`, `agboss.lease.previous_token`), and the audit log's `Takeover` and `HandedOver`
rows keep the `traceparent` of the span the lost pass was at (the hex only, `DataKind.None`, never a `tracestate`). No migration.
