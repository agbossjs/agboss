import type { TracerProvider } from "@opentelemetry/api";
import { tracingOf, type ExecutionTracing, type TracingAdapter } from "../tracing/index.js";
import type { TraceMask } from "../tracing/types.js";
import type { PiiRuntime } from "../pii/runtime.js";
import type { RecordNamesDeps } from "../pii/sensitive-names.js";
import { spanFieldsOf } from "../pii/span-fields.js";

/**
 * A workflow's tracing (#1324f, #1130): its spans go to the application instance's `tracerProvider`
 * only (`parts.infrastructure` is one per instance), masked by the workflow's `sensitive` fields (#1763) and its policies.
 */
export const tracingFor = (
  options: { readonly tracerProvider?: TracerProvider | TracingAdapter },
  {
    bundle,
    pii,
    contexts,
  }: Pick<RecordNamesDeps, "contexts"> & {
    readonly bundle: Pick<RecordNamesDeps, "graph">;
    readonly pii: PiiRuntime;
  },
  workflow: string,
  parts: { readonly infrastructure: object },
): Promise<ExecutionTracing | undefined> => {
  const hidden = spanFieldsOf({ graph: bundle.graph, contexts });
  const { observability } = pii;
  const mask: TraceMask = {
    traceData: (data) => observability.traceData(data),
    ...(hidden === undefined ? {} : { hidden }),
  };
  return tracingOf(options.tracerProvider, mask, { workflow, owner: parts.infrastructure });
};
