/** What the child process of the hidden evaluation (#1468) is given of the parent's environment: an allow-list, and the switches that win over it. */

/**
 * The fixed infrastructure names, the only variables the child gets whatever the application is: how to find a program and how to
 * reach the network (a proxy, the certificates). HOME, TMPDIR and the working directory are the private folder's. Everything else
 * the child gets is named by the suite's own components (`holdout-hidden-declared.ts`): the variables its model providers
 * declare — their keys, endpoints and headers, whatever the names. Nothing else passes — no `NODE_OPTIONS`, no tracer, no
 * exporter, no log sink, no secret the application does not declare, whatever its name.
 */
export const CHILD_INFRASTRUCTURE: readonly string[] = [
  "PATH",
  "NODE_EXTRA_CA_CERTS",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
];

/**
 * What the child is told in place, over anything the parent had and over any name the application declares: the switches that
 * turn off what is set up in code and is on unless told otherwise — the OpenTelemetry SDK and its three exporters, LangChain's and
 * LangSmith's tracing — and the VCR switch at the one mode that never records (the hidden clone has no cassette at all). AGBoss
 * has no other trace or export switch.
 */
export const CHILD_OFF: Readonly<Record<string, string>> = {
  OTEL_SDK_DISABLED: "true",
  OTEL_TRACES_EXPORTER: "none",
  OTEL_METRICS_EXPORTER: "none",
  OTEL_LOGS_EXPORTER: "none",
  LANGCHAIN_TRACING_V2: "false",
  LANGSMITH_TRACING: "false",
  AGBOSS_VCR_MODE: "replay",
  AGBOSS_VCR_RECORD_IN_CI: "0",
};

/**
 * The environment of the child: the infrastructure names and the `declared` ones the parent has, the switches that win over them,
 * and the private folder as HOME and TMPDIR.
 */
export function childEnvOf(
  env: NodeJS.ProcessEnv,
  scratch: string,
  declared: readonly string[],
): NodeJS.ProcessEnv {
  const taken = Object.fromEntries(
    [...CHILD_INFRASTRUCTURE, ...declared].flatMap((name) => {
      const value = env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
  return { ...taken, ...CHILD_OFF, HOME: scratch, TMPDIR: scratch };
}
