/** What the child process of the hidden evaluation (#1468) is given of the parent's environment: an allow-list, and the switches that win over it. */

/**
 * The only variables the child gets from the parent's environment, named one by one: how to find a program and to reach a model
 * (the keys and endpoints of the model providers, a proxy, the certificates). HOME, TMPDIR and the working directory are the
 * private folder's. Nothing else passes — no `NODE_OPTIONS`, no tracer, no exporter, no log sink, whatever its name.
 */
export const CHILD_ENV: readonly string[] = [
  "PATH",
  "NODE_EXTRA_CA_CERTS",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "GOOGLE_API_KEY",
  "GEMINI_API_KEY",
  "MISTRAL_API_KEY",
  "COHERE_API_KEY",
  "GROQ_API_KEY",
  "OPENROUTER_API_KEY",
  "OPEN_ROUTER_KEY",
  "AZURE_OPENAI_API_KEY",
  "AZURE_OPENAI_ENDPOINT",
];

/**
 * What the child is told in place, over anything the parent had: the switches that turn off what is set up in code and is on unless
 * told otherwise — the OpenTelemetry SDK and its three exporters, LangChain's and LangSmith's tracing — and the VCR switch at the
 * one mode that never records (the hidden clone has no cassette at all). AGBoss has no other trace or export switch.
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

/** The environment of the child: the named variables the parent has, the switches that win over them, and the private folder as HOME and TMPDIR. */
export function childEnvOf(env: NodeJS.ProcessEnv, scratch: string): NodeJS.ProcessEnv {
  const taken = Object.fromEntries(
    CHILD_ENV.flatMap((name) => {
      const value = env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
  return { ...taken, ...CHILD_OFF, HOME: scratch, TMPDIR: scratch };
}
