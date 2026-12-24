import { SpanStatusCode } from "@opentelemetry/api";
import type { AppTrace, OpenSpan } from "./app-trace.js";
import { maskedAttributes, textOf } from "./span-values.js";

/**
 * How every span of the framework ends: the one way for a run LangChain reports and for a call that is none. An error's
 * text may quote anything its run or a child's held, so in an application with a `sensitive` field anywhere a span shows an
 * error's class and code only (#1763); the history keeps its masked text.
 */

/** How a run ended: its output, or its error; the numbers a model call reports. */
export interface RunEnd {
  readonly output?: unknown;
  readonly error?: unknown;
  readonly numbers?: Record<string, number>;
}

/** What a thrown value that is no error is told by. */
const NO_ERROR = "a thrown value that is no Error";

/** An error by its class and its code, without its text. */
function classAndCodeOf(error: unknown): string {
  if (!(error instanceof Error)) return NO_ERROR;
  const { code } = error as { code?: unknown };
  return typeof code === "string" ? `${error.name} (${code})` : error.name;
}

const textOfError = (error: unknown): string =>
  error instanceof Error ? error.message : textOf(error);

/** Sets what a run ended with on its span — its texts masked like every other — before it ends. */
async function recordEnd(app: AppTrace, { span, masks }: OpenSpan, end: RunEnd): Promise<void> {
  if (end.numbers !== undefined) span.setAttributes(end.numbers);
  if (end.output !== undefined)
    span.setAttributes(await maskedAttributes({ "output.value": textOf(end.output) }, masks));
  const { error } = end;
  if (error === undefined) return;
  const shown = await maskedAttributes(
    {
      "exception.type": error instanceof Error ? error.name : "Error",
      "exception.message": app.hasSensitiveField ? classAndCodeOf(error) : textOfError(error),
    },
    masks,
  );
  span.addEvent("exception", shown);
  span.setStatus({ code: SpanStatusCode.ERROR, message: String(shown["exception.message"]) });
}

/** Runs `work` after what the span waits for, never rejecting; its end waits for it too. */
export function settleSpan(app: AppTrace, open: OpenSpan, work: () => Promise<void>): void {
  open.ready = open.ready.then(work).catch(() => undefined);
  app.track(open.ready);
}

/** Ends the span once everything before it is set. */
export function endSpan(app: AppTrace, open: OpenSpan, end: RunEnd): void {
  settleSpan(app, open, () => recordEnd(app, open, end));
  settleSpan(app, open, () => {
    open.span.end();
    return Promise.resolve();
  });
}
