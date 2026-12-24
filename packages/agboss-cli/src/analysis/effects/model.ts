import type ts from "typescript";
import { frameworkBaseOf, type SourceComponent } from "../components.js";
import type { SourceProject } from "../source-project.js";

/**
 * What the source effect checks (#1459) know: the five classes a service says, the closed lists the
 * rules of decision 57 name, and what a finding is.
 */

/** The five classes a service can say. */
export type Effect = "pure" | "reads" | "writes-idempotent" | "writes-db" | "writes-external";

export const WRITING: ReadonlySet<string> = new Set([
  "writes-idempotent",
  "writes-db",
  "writes-external",
]);

/** The framework tokens that are pure: everything else of `@agboss/*` in a service's `deps` is outside. */
export const PURE_FRAMEWORK: ReadonlySet<string> = new Set([
  "Clock",
  "StoreClock",
  "IdGenerator",
  "Logger",
  "ComponentOptions",
  "ExecutionContext",
  "TenantContext",
  "ApplicationContext",
  "Metrics",
  "StepLogger",
]);

/** The ambient names that are I/O. */
export const AMBIENT_NAMES: ReadonlySet<string> = new Set([
  "fetch",
  "WebSocket",
  "EventSource",
  "XMLHttpRequest",
]);

/** The property chains of `process` that are I/O. */
export const AMBIENT_CHAINS: readonly string[] = [
  "process.env",
  "process.stdout",
  "process.stderr",
  "process.stdin",
  "process.exit",
  "process.kill",
];

/** Node built-ins a service may load without saying it: no I/O of their own. */
export const PURE_NODE: ReadonlySet<string> = new Set([
  "path",
  "url",
  "util",
  "buffer",
  "crypto",
  "assert",
  "events",
  "stream",
]);

/** Node built-ins that are I/O: a component using one does ambient I/O. */
export const IO_NODE: ReadonlySet<string> = new Set([
  "http",
  "https",
  "http2",
  "net",
  "tls",
  "dgram",
  "dns",
  "fs",
  "fs/promises",
  "child_process",
  "cluster",
  "worker_threads",
]);

/** The decorators of components that are read-only by kind (decision 73 and #1459); see `isReadOnlyKind` for the two that have none. */
export const READ_ONLY_KINDS: ReadonlySet<string> = new Set([
  "Router",
  "Judge",
  "Arbiter",
  "InputGuardrail",
  "OutputGuardrail",
  "RagReranker",
  "ChannelInterpreter",
  "ChannelSelector",
  "WorkingCalendar",
  "HttpAuthenticator",
  "ControlPlaneAuthenticator",
  "Budget",
  "HealthCheck",
  "Schedule",
  "PiiPolicy",
  "ModelProvider",
  "ToolApproval",
  "ExternalTask",
]);

/**
 * The classes that are read-only by kind and have no decorator of their own to say so (decision 61 and #1459): a
 * project's `extends FileRedactor` / `extends FileTranscriber`, listed as a service with `@Injectable`.
 */
const READ_ONLY_BASES: ReadonlySet<string> = new Set(["FileRedactor", "FileTranscriber"]);

/** Whether a component is read-only by kind: one of the decorators above, or a `FileRedactor` / `FileTranscriber` of the project. */
export const isReadOnlyKind = (component: SourceComponent): boolean =>
  READ_ONLY_KINDS.has(component.decorator) ||
  READ_ONLY_BASES.has(frameworkBaseOf(component.declaration) ?? "");

/** One finding of the effect checks. */
export interface EffectFinding {
  readonly code:
    | "effect.service-undeclared"
    | "effect.ambient-io"
    | "effect.read-only-kind"
    | "effect.read-only-reaches-write"
    | "effect.simulate-writes"
    | "effect.unprotected-write";
  readonly component: SourceComponent;
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

/** The project file and the 1-based line of a node. */
export function at(project: SourceProject, node: ts.Node): { file: string; line: number } {
  const file = node.getSourceFile();
  return {
    file: project.pathOf(file) ?? file.fileName,
    line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1,
  };
}

/** Whether a component is a tool or an action: the code the effect statement is about. */
export const isStep = (component: SourceComponent): boolean =>
  component.decorator === "Tool" || component.decorator === "Action";
