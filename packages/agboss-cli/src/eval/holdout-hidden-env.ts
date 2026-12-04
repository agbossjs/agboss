/**
 * What the hidden run (#1468) is told of the environment: nothing that switches an exporter of traces, metrics or logs, a cassette's
 * recording or a store's path on — the variables are dropped, the exporters forced off and the cassettes forced to replay — for
 * the run's own environment and the process's, which the run's libraries read.
 */

/** What the environment switches on besides the run: exporters of traces, metrics and logs, the cassettes' recording, a store's path. */
const SWITCHED_ON =
  /^(OTEL_|LANGFUSE_|AGBOSS_VCR_|AGBOSS_SQLITE_PATH$|AGBOSS_MESH|AGBOSS_MANIFEST_PATH$|DD_|SENTRY_|HONEYCOMB_|NEW_RELIC_|NEWRELIC_|ELASTIC_APM_|SPLUNK_|JAEGER_|ZIPKIN_|GOOGLE_CLOUD_TRACE|APPLICATIONINSIGHTS_)/u;

/** What the hidden run is told in place: every exporter off, the cassettes replay only. */
const FORCED: Readonly<Record<string, string>> = {
  OTEL_SDK_DISABLED: "true",
  OTEL_TRACES_EXPORTER: "none",
  OTEL_METRICS_EXPORTER: "none",
  OTEL_LOGS_EXPORTER: "none",
  AGBOSS_VCR_MODE: "replay",
};

/** The environment of the hidden run: the given one without anything that switches an exporter or a recording on, and the forced words. */
export function hiddenEnvOf(env: NodeJS.ProcessEnv, scratch?: string): NodeJS.ProcessEnv {
  const kept = Object.fromEntries(Object.entries(env).filter(([name]) => !SWITCHED_ON.test(name)));
  return { ...kept, ...FORCED, ...(scratch === undefined ? {} : { TMPDIR: scratch }) };
}

/** Runs `work` with the process's own environment as `hiddenEnvOf` makes it, and puts it back whatever happens. */
export async function inHiddenEnv<T>(scratch: string, work: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  const hidden = hiddenEnvOf(saved, scratch);
  for (const name of Object.keys(saved))
    if (!(name in hidden)) Reflect.deleteProperty(process.env, name);
  Object.assign(process.env, hidden);
  try {
    return await work();
  } finally {
    for (const name of Object.keys(process.env))
      if (!(name in saved)) Reflect.deleteProperty(process.env, name);
    Object.assign(process.env, saved);
  }
}
