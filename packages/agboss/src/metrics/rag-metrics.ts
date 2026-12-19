import type { Meter } from "@opentelemetry/api";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { RagMeters } from "./call-meters.js";
import { guardedOf } from "./guarded-metric.js";
import { METRICS } from "./metric-catalog.js";
import { counterOf } from "./metrics-observer.js";
import { currentWorkflowName, histogramOf } from "./model-metrics.js";

/**
 * The `@Rag` and `@RagReranker` meters (#1612): labels are the rag's and the reranker's names (the
 * code's), the retrieval mode and the outcome (enums), the workflow — never a query or a passage.
 */
export function ragMetersOn(meter: Meter, log: FrameworkLog): RagMeters {
  const retrievals = counterOf(meter, METRICS.ragRetrievals);
  const duration = histogramOf(meter, METRICS.ragRetrievalDuration);
  const results = histogramOf(meter, METRICS.ragRetrievalResults);
  const reranks = counterOf(meter, METRICS.ragReranks);
  const rerankDuration = histogramOf(meter, METRICS.ragRerankDuration);
  const guarded = guardedOf(log, "rag");
  return {
    retrieval: (report) => {
      guarded(() => {
        const { rag, mode } = report;
        const outcome = report.failed ? "failed" : report.results === 0 ? "empty" : "succeeded";
        retrievals.add(1, { rag, workflow: currentWorkflowName(), mode, outcome });
        duration.record(report.seconds, { rag, mode });
        // a failed retrieval returned nothing: its zero would hide an empty index
        if (!report.failed) results.record(report.results, { rag, mode });
      });
    },
    rerank: (report) => {
      guarded(() => {
        const { rag, reranker } = report;
        reranks.add(1, { rag, reranker, workflow: currentWorkflowName(), outcome: report.outcome });
        rerankDuration.record(report.seconds, { rag, reranker });
      });
    },
  };
}
