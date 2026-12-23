import type { BuildOptions } from "../app/app-deps.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { OtelLogSink } from "../logging/otel-logs.js";
import { frameworkPackageJson } from "../package-json.js";

/**
 * The OpenTelemetry sink of `createApp({ loggerProvider })` (#1610): none without one. With a
 * `loggerProvider` or a `tracerProvider` the part that reads the active span and builds a record's
 * `Context` is loaded — the root import loads no `@opentelemetry/*` module.
 */
export async function logSinkOf(options: BuildOptions): Promise<OtelLogSink | undefined> {
  if (options.loggerProvider === undefined && options.tracerProvider === undefined)
    return undefined;
  (await lazyLoad(import("../logging/otel-context.js"))).installOtelContext();
  if (options.loggerProvider === undefined) return undefined;
  const parsed = frameworkPackageJson();
  const version =
    typeof parsed === "object" && parsed !== null && "version" in parsed
      ? parsed.version
      : undefined;
  return new OtelLogSink(options.loggerProvider, typeof version === "string" ? version : "unknown");
}
