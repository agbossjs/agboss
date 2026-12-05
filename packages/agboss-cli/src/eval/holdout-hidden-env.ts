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

/** The names whose value changes how the child process runs, besides everything that starts `NODE_`, `LD_` or `DYLD_`. */
const PROCESS_VARIABLES: ReadonlySet<string> = new Set([
  ...CHILD_INFRASTRUCTURE,
  ...Object.keys(CHILD_OFF),
  "HOME",
  "TMPDIR",
  "SHELL",
]);

/** `NODE_OPTIONS` and every other `NODE_*` (the runtime's), `LD_*` and `DYLD_*` (the loader's). */
const LOADER_PREFIX = /^(?:NODE_|LD_|DYLD_)/u;

/**
 * Whether a declared name may never be the child's: it changes how a process runs (`NODE_OPTIONS`, `LD_PRELOAD`,
 * `DYLD_INSERT_LIBRARIES`, `PATH`, `HOME`, `TMPDIR`, `SHELL`), or the child has it already, fixed (the infrastructure names) or
 * forced (the switches). A key's name is its own business: `GITHUB_TOKEN` is allowed. Case does not matter: some systems read a
 * name without it.
 */
function isRefused(name: string): boolean {
  const upper = name.toUpperCase();
  return PROCESS_VARIABLES.has(upper) || LOADER_PREFIX.test(upper);
}

/** The declared names the child never gets, in the order declared: a finding of the run, the name and never a value. */
export const refusedOf = (declared: readonly string[]): readonly string[] =>
  declared.filter(isRefused);

/**
 * The environment of the child: the infrastructure names and the `declared` ones the parent has (but a name that changes how a
 * process runs, `refusedOf`), the switches that win over them, and the private folder as HOME and TMPDIR.
 */
export function childEnvOf(
  env: NodeJS.ProcessEnv,
  scratch: string,
  declared: readonly string[],
): NodeJS.ProcessEnv {
  const taken = Object.fromEntries(
    [...CHILD_INFRASTRUCTURE, ...declared.filter((name) => !isRefused(name))].flatMap((name) => {
      const value = env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
  return { ...taken, ...CHILD_OFF, HOME: scratch, TMPDIR: scratch };
}
