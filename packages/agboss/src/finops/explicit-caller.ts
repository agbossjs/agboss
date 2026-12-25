import type { UsageRecord } from "./usage.js";

/**
 * The callers that name themselves: a knowledge base's search, its reranker, a PII policy's model, a file's reader, and
 * the checks of a step, whose calls are counted as they are billed (#1872).
 */
const EXPLICIT_PREFIXES = [
  "rag:",
  "reranker:",
  "pii:",
  "files:",
  "judge:",
  "arbiter:",
  "guardrail:",
] as const;

/**
 * The caller of a spend reported inside a step or a tool call: the one the service named
 * (`rag:<name>`, `reranker:<name>`, `pii:<policy>`, `files:redactor`), else `fallback` (`tool:<name>`, `action:<name>`).
 * What a knowledge base and its reranker spend stays in the rag category wherever it is searched from, and
 * what reading a file cost stays in the files category when its step fails (#899).
 */
export const callerOfSpend = (record: UsageRecord, fallback: string): string =>
  EXPLICIT_PREFIXES.some((prefix) => record.caller.startsWith(prefix)) ? record.caller : fallback;
