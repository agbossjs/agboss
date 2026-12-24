/** The mutation shards of what the framework tells about itself: the log, the traces, the execution stream, the metrics. */

/** The shard `logging`. */
export function loggingShard() {
  return {
    configFile: "vitest.mutation-logging.config.ts",
    mutate: [
      "src/logging/{log-pipeline,call-site,log-payload,step-logger,json-logger,otel-logs}.ts",
      "src/pii/masked-logger.ts",
      "src/pii/detector-timeout.ts",
    ],
  };
}

/** The shard `tracing`. */
export function tracingShard() {
  return {
    configFile: "vitest.mutation-tracing.config.ts",
    mutate: [
      "src/tracing/{w3c-trace-context,trace-origin,frame-trace-of,pause-links,takeover-link,queued-child-link}.ts",
      "src/mesh/inbound-trace.ts",
      // #1763: how every span ends, and the sensitive fields and values of a workflow's tree hidden in its texts
      "src/tracing/{span-end,span-known}.ts",
      "src/pii/tree-rules.ts",
    ],
  };
}

/** The shard `execution-stream`. */
export function executionStreamShard() {
  return {
    configFile: "vitest.mutation-execution-stream.config.ts",
    mutate: [
      "src/infrastructure/{execution-stream.repository,sqlite/sqlite-execution-stream.repository,sqlite/sqlite-execution-stream-rows}.ts",
      "src/app/{watch-execution,execution-stream-view,stream-recorder,stream-recording,stream-observer}.ts",
      "src/infrastructure/retention-streams.ts",
      "src/application/stream-recording-setup.ts",
      "src/application/retention-stream.ts",
      "src/application/instance-watch.ts",
      "src/run/stream/{stream-observability-masker,stream-mask-window,stream-segment-cut,stream-shown-context}.ts",
      "src/http/{execution-sse-frames,execution-sse-serve}.ts",
    ],
  };
}

/** The shard `metrics`. */
export function metricsShard() {
  return {
    configFile: "vitest.mutation-metrics.config.ts",
    mutate: [
      "src/metrics/model-metrics.ts",
      "src/metrics/model-gauges.ts",
      "src/metrics/rag-metrics.ts",
      "src/metrics/channel-meters.ts",
      "src/metrics/channel-metrics.ts",
      "src/metrics/guarded-metric.ts",
      "src/models/calls/call-outcome.ts",
      "src/models/calls/metered-call.ts",
      "src/models/calls/metered-chat.ts",
      "src/models/late-model.ts",
      "src/models/calls/operation-scope.ts",
      "src/metrics/delivery-timing.ts",
      "src/rag/metered-retrieval.ts",
    ],
  };
}
