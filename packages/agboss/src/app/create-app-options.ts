import type { MeterProvider, TracerProvider } from "@opentelemetry/api";
import type { ProfileSelection } from "../config/profile-names.js";
import type { TracingAdapter } from "../tracing/types.js";
import type { LoggingAdapter, OtelLoggerProvider } from "../logging/otel-logs.js";
import type { ExecutionRole } from "./execution-role.js";

/**
 * `createApp` options (#834): the profiles layered on the application, and where the
 * instance publishes its metrics and its spans — nothing else. Infrastructure is listed in
 * `@Application({ providers })`; every other setting is an `@Application` option, and the seams a
 * test or a tool replaces (models, MCP transports, the process environment) are on the internal
 * build path only (`testWith`, the CLI).
 */
export interface CreateAppOptions {
  /**
   * The profiles: `src/config/<name>.config.ts|yaml` next to the application file, layered left to
   * right over `base.config.*` — `"prod"`, `"prod,economy"` (or `"prod+economy"`) or
   * `["prod", "economy"]`. Default `"dev"`; a profile that is named and has no file fails, naming
   * the ones that exist.
   */
  readonly profile?: ProfileSelection | undefined;
  /**
   * Where the instance publishes its metrics (#485, Wiki → Metrics): an OpenTelemetry
   * `MeterProvider` — an SDK one with a Prometheus or an OTLP exporter, or the global one
   * (`metrics.getMeterProvider()`). A runtime object, so an option here and not of `@Application`.
   * Absent = no metrics: nothing loaded, no store read.
   */
  readonly meterProvider?: MeterProvider;
  /**
   * Where the instance's spans go (#1324f, Wiki → Tracing): vendor-neutral OpenTelemetry. Either
   * your own `TracerProvider` (`app.close()` only flushes it: you shut it down), or a
   * `TracingAdapter` such as `LangfuseTracer` from `@agboss/langfuse` (the application owns it:
   * `app.close()` flushes and shuts it down, and `ExecutionOutput.traceUrl` is its link). Whatever
   * provider, every value is masked by the workflow's `@PiiPolicy` policies — a child workflow's
   * by its ancestors' too — before it is set on a span. Absent = no tracing.
   */
  readonly tracerProvider?: TracerProvider | TracingAdapter;
  /**
   * Where the instance's log records go besides its `Logger` (#1610, Wiki → Observability): an
   * OpenTelemetry `LoggerProvider` — `@opentelemetry/sdk-logs`' — the caller owns (`app.close()` only
   * flushes it), or a `LoggingAdapter` the application owns (`app.close()` flushes and shuts it down).
   * Every entry the framework and a component's `StepLogger` write is emitted as a `LogRecord`
   * correlated with the active trace, its message and attributes masked by the workflow's
   * `@PiiPolicy` policies first. Absent = the `Logger` alone.
   */
  readonly loggerProvider?: OtelLoggerProvider | LoggingAdapter;
  /**
   * Whether `createApp` listens for SIGTERM and SIGINT and calls `app.close()` (the graceful stop,
   * #265 S51; a second signal interrupts at once, and once the app has closed the signal is raised
   * again so the process ends as it would have). Default `false`: a library never takes the
   * process's signals unasked; `@agboss/cli` passes `true`. A host that runs its own shutdown calls
   * `app.close()` itself.
   */
  readonly handleSignals?: boolean;
  /**
   * The environment the instance reads its `defineEnv` values and secrets from. Default
   * `process.env`; a map of your own keeps the process's untouched (as `testWith` does).
   */
  readonly processEnv?: NodeJS.ProcessEnv;
  /**
   * Which execution duties this process runs (#1614, ADR-0045). Default `ExecutionRole.All`. A runtime setting of
   * the instance, outside the attested manifest: the same build runs as `Ingress`, `Api` and `Worker`, and `role`
   * changes neither its `configHash` nor a `ResumeSnapshot`.
   */
  readonly role?: ExecutionRole | undefined;
  /**
   * Whether this process is a canary of its build (#1665, ADR-0048): of the root queue it claims only the roots an experiment
   * pinned to its build, and it recovers, wakes and expires only the trees its build took last; everything else stays the
   * primary workers'. Default: `AGBOSS_CANARY` (`true` or `false`), else `false`. Outside the attested manifest, like `role`.
   */
  readonly canary?: boolean | undefined;
}
