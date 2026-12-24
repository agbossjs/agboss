import type { TracerProvider } from "@opentelemetry/api";
import { tracingOf, type ExecutionTracing, type TracingAdapter } from "../tracing/index.js";
import type { PiiRuntime } from "../pii/runtime.js";
import type { TreeRules } from "../pii/tree-rules.js";

/**
 * A workflow's tracing (#1324f, #1130): its spans go to the application instance's `tracerProvider`
 * only (`parts.infrastructure` is one per instance), masked by its tree's `sensitive` fields (#1763) and its policies.
 */
export const tracingFor = (
  options: { readonly tracerProvider?: TracerProvider | TracingAdapter },
  { pii: { observability }, rules }: { readonly pii: PiiRuntime; readonly rules: TreeRules },
  workflow: string,
  parts: { readonly infrastructure: object },
): Promise<ExecutionTracing | undefined> =>
  tracingOf(
    options.tracerProvider,
    { traceData: (data) => observability.traceData(data), rules },
    { workflow, owner: parts.infrastructure },
  );
