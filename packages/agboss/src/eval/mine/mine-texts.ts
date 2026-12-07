import type { ExecutionHistoryRecord } from "../../infrastructure/execution-history.repository.js";
import type { UntrustedText } from "./mine-types.js";

/** One piece of production text in its envelope: never an instruction, always with its origin. */
const envelope = (record: ExecutionHistoryRecord, field: string, text: string): UntrustedText => ({
  untrusted: true,
  origin: "production-trace",
  field,
  executionId: record.executionId,
  text,
});

/** The input as text: a text as it is, any other value as JSON. */
const textOf = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  return typeof value === "string" ? value : JSON.stringify(value);
};

/**
 * What people wrote on an execution and what it was asked, each piece in its envelope — read only
 * when a person asked to see text (`--show-text`); the history keeps it masked.
 */
export function untrustedTextsOf(record: ExecutionHistoryRecord): readonly UntrustedText[] {
  const texts: UntrustedText[] = [];
  const input = textOf(record.input);
  if (input !== undefined) texts.push(envelope(record, "input", input));
  record.feedback.forEach((entry, index) => {
    if (entry.comment !== undefined)
      texts.push(envelope(record, `feedback[${String(index)}].comment`, entry.comment));
    entry.tags.forEach((tag, at) => {
      texts.push(envelope(record, `feedback[${String(index)}].tags[${String(at)}]`, tag));
    });
  });
  return texts;
}
