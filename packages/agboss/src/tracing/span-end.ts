import { SpanStatusCode } from "@opentelemetry/api";
import type { Class } from "../components/injection.js";
import { codeOfErrorClass } from "../core/error-record.js";
import { MASK_FAILED, type AppTrace, type OpenSpan } from "./app-trace.js";
import { asSpanExport } from "./export-scope.js";
import { NOT_HIDDEN } from "../pii/hidden-on-failure.js";
import { HIDDEN_TEXT } from "../pii/text-reading.js";
import { errorValuesHidden, heldHidden, rememberEnded } from "./span-known.js";
import { maskedAttributes, textOf } from "./span-values.js";

/**
 * How every span of the framework ends: the one way for a run LangChain reports and for a call that is none. An error is
 * told by its masked text, as the history keeps it (#1763): the `sensitive` values its run, the runs around it and the
 * children it came from held are hidden, then the policies applied. Where that could not be done, by its class and code.
 */

/** How a run ended: its output, or its error; the numbers a model call reports. */
export interface RunEnd {
  readonly output?: unknown;
  readonly error?: unknown;
  readonly numbers?: Record<string, number>;
}

/** What a thrown value that is no error is told by. */
const NO_ERROR = "a thrown value that is no Error";

/** An error's class: its `name` may be set at run time, as its text is. */
const classOf = (error: Error): string => error.constructor.name;

/** An error by its class and the code its class declares: a `code` set at run time may hold anything. */
function classAndCodeOf(error: unknown): string {
  if (!(error instanceof Error)) return NO_ERROR;
  const code = codeOfErrorClass(error.constructor as Class);
  const name = classOf(error);
  return code === undefined || code === name ? name : `${name} (${code})`;
}

const textOfError = (error: unknown): string =>
  error instanceof Error ? error.message : textOf(error);

/** What a text is that says nothing: its mask failed or ran out of time, or it names a sensitive field, so it is hidden whole. */
const EMPTY_TEXTS: readonly unknown[] = [MASK_FAILED, NOT_HIDDEN, HIDDEN_TEXT];
const isEmpty = (shown: unknown): boolean => EMPTY_TEXTS.includes(shown);

/** Sets what a run ended with on its span — its texts masked like every other — before it ends. */
async function recordEnd({ span, masks, known }: OpenSpan, end: RunEnd): Promise<void> {
  if (end.numbers !== undefined) span.setAttributes(end.numbers);
  const { error, output } = end;
  if (output !== undefined) {
    const own = heldHidden(masks, output);
    const texts = { "output.value": textOf(output) };
    span.setAttributes(await maskedAttributes(texts, masks, (value) => known(own(value))));
  }
  if (error === undefined) return;
  const quoted = errorValuesHidden(error);
  const shown = await maskedAttributes(
    {
      "exception.type": error instanceof Error ? error.name : "Error",
      "exception.message": textOfError(error),
    },
    masks,
    (value) => known(quoted(value)),
  );
  const type = shown["exception.type"];
  const text = shown["exception.message"];
  const message = isEmpty(text) ? classAndCodeOf(error) : String(text);
  span.addEvent("exception", {
    "exception.type": isEmpty(type) && error instanceof Error ? classOf(error) : String(type),
    "exception.message": message,
  });
  span.setStatus({ code: SpanStatusCode.ERROR, message });
}

/** Runs `work` after what the span waits for, never rejecting; its end waits for it too. */
export function settleSpan(app: AppTrace, open: OpenSpan, work: () => Promise<void>): void {
  open.ready = open.ready.then(work).catch(() => undefined);
  app.track(open.ready);
}

/** Ends the span once everything before it is set. */
export function endSpan(app: AppTrace, open: OpenSpan, end: RunEnd): void {
  app.live.delete(open.span.spanContext().spanId);
  // now, not when its texts are masked: the span around it may end with the same error first
  rememberEnded(end.error, open.known);
  settleSpan(app, open, () => recordEnd(open, end));
  settleSpan(app, open, () => {
    // what its processors send for it is the framework's export, never the application's request (#884)
    asSpanExport(() => {
      open.span.end();
    });
    return Promise.resolve();
  });
}
