import type {
  AuditEventStep,
  ExecutionAuditEventBase,
  ExecutionAuditEventKind,
} from "./execution-audit-log.repository.js";

/** What failed on a tool's answer after the tool had run (#1763). */
export enum ToolAnswerWithheldReason {
  /** A PII detector failed or did not answer in time. */
  Detection = "detection",
  /** The tool gave something that does not fit its output DTO. */
  Output = "output",
  /** A file of the answer could not be read, transcribed, redacted or shown within the agent's limits. */
  Files = "files",
  /** An input guardrail could not decide on the answer's files. */
  Guardrail = "guardrail",
  /** A tool interceptor's hook after the tool failed. */
  Interceptor = "interceptor",
  /** The file store did not take a file of the answer. */
  FileStore = "file-store",
  /** The answer could not be written as text or recorded. */
  Processing = "processing",
}

/** A tool's answer withheld (`ExecutionAuditEventKind.ToolAnswerWithheld`, #1763): the tool, the call and why, never the answer. */
export interface ToolAnswerWithheldRecord extends ExecutionAuditEventBase {
  readonly kind: ExecutionAuditEventKind.ToolAnswerWithheld;
  readonly tool: string;
  /** The SHA-256 of the step's key and the call's id: the id itself is the model provider's text, and may hold anything. */
  readonly callHash: string;
  readonly reason: ToolAnswerWithheldReason;
  readonly step: AuditEventStep;
}
