---
section: Added
issue: 1610
---

**Structured JSON and OpenTelemetry logging, trace correlation and the PII-masked step logger** (#1610):
`LogEntry` now carries its place — `instanceId`, `buildId`, the execution tree (`rootExecutionId`,
`parentExecutionId`, `executionId`, `threadId`), the step (`workflow`, `nodeId`, `visitNumber`, `callId`,
`itemIndex`, `copyNumber`), `leaseToken`, the W3C `traceId` / `spanId` / `traceFlags` and JSON-safe
`attributes`. `JsonLogger` (`JsonLogger.configure({ dialect: "gcp", gcpProjectId })`) writes one JSON line
per entry for CloudWatch, Cloud Logging, Datadog and Loki. `StepLogger` (`deps: [StepLogger]`, no provider to
list) logs from any component, masked by the workflow chain's `@PiiPolicy` policies — a project's asynchronous
detector, `sensitive` context values and a file's bytes included — in the order of the calls; the `Logger` a
component injects goes through the same pipeline. `createApp(App, { loggerProvider })` tees every entry as an
OpenTelemetry `LogRecord` correlated with the active span (structural, no `@opentelemetry/api-logs`
dependency), `app.flushLogs()` waits for the pending entries, and `app.close()` flushes (and, for a
`LoggingAdapter`, shuts down) the provider before `onDestroy`. `agboss check` warns `[log.raw-console]` for a
component that writes to the global `console` (an error under `language: { warnings: error }`), and
`@agboss/core/eslint` has `agboss/no-raw-console`. A custom `@PiiPolicy` whose `findMatches` returns a
rejected promise no longer raises an unhandled rejection when a framework log line is masked. No migration:
a `Logger` that reads only the fields it had keeps working.
A project's own `@PiiPolicy` detector gets a bound: `@PiiPolicy({ action, timeout })` (five seconds when left
out; `[pii.timeout-invalid]` for a bad value) — an entry whose detector has not answered by then, or by the end
of `app.close({ timeout })`, is written as `MASK_FAILED`, never raw, so a stuck detector holds neither the
queue nor the stop.
