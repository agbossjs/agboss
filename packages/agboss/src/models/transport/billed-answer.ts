import { StepLocal } from "../../core/step-local.js";
import { factOf, failedCallWith } from "./failed-call.js";
import { partialSpendOf, withPartialSpend, type PartialSpend } from "./stream-partial.js";

/**
 * The rule of every billed call: a provider that answered 2xx has billed the call, whatever becomes of the answer.
 * `read` makes a result of it; anything it throws — a body that is no JSON, an answer of another shape, an abort
 * between two requests — carries what the call had `spent` by then, on an error of this call's own. `spent` is asked
 * when `read` fails, so it says what was known at that moment; none when nothing was billed yet.
 */
export async function billedAnswer<T>(
  spent: (error: unknown) => PartialSpend | undefined,
  read: () => T | Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    const spend = spent(error);
    throw spend === undefined ? error : withPartialSpend(error, spend);
  }
}

/** A 2xx that is an HTML page comes from a proxy or a login wall, not from the model's provider: nobody billed it. */
export const isPage = (response: Response): boolean => {
  const header = response.headers.get("content-type");
  // Stryker disable next-line StringLiteral: equivalent: any non-HTML fallback string fails the HTML content-type regex
  const type = header ?? "";
  return /^\s*(?:text\/html|application\/xhtml\+xml)/i.test(type);
};

/** The attempts of the provider call made now that were billed and made again (review 0.1.4 M1). */
const retriedNow = new StepLocal<PartialSpend[]>();

/** The attempt runner's word that it makes a call again after `error`: what that attempt was billed is kept. */
export function tellRetried(error: unknown): void {
  const spend = partialSpendOf(error);
  if (spend !== undefined) retriedNow.getStore()?.push(spend);
}

/** What the attempts of a failed call before its last one were billed. */
export const retriedOf = (error: unknown): readonly PartialSpend[] =>
  factOf(error, "retried") ?? [];

/** Every attempt of a failed call that was billed, in the order they were made: the retried ones, then the last. */
export function billedSpendsOf(error: unknown): readonly PartialSpend[] {
  const last = partialSpendOf(error);
  return last === undefined ? retriedOf(error) : [...retriedOf(error), last];
}

/** `chunks` with each of its steps made in `run`: a generator's work runs where it is read, not where it was made. */
export async function* steppedIn<T>(
  run: (work: () => Promise<IteratorResult<T, unknown>>) => Promise<IteratorResult<T, unknown>>,
  chunks: AsyncGenerator<T, unknown>,
): AsyncGenerator<T> {
  try {
    for (;;) {
      const step = await run(() => chunks.next());
      if (step.done === true) return;
      yield step.value;
    }
  } finally {
    await run(() => chunks.return(undefined));
  }
}

/**
 * `hearingRetries` for a streamed call: `mark` is given the first chunk and what the attempts before the stream were
 * billed — a stream that began is not made again. Inside a call that is heard already, that one hears them.
 */
export async function* hearingStreamRetries<T>(
  chunks: AsyncGenerator<T>,
  mark: (first: T, retried: readonly PartialSpend[]) => void,
): AsyncGenerator<T> {
  if (retriedNow.getStore() !== undefined) {
    yield* chunks;
    return;
  }
  const retried: PartialSpend[] = [];
  let isFirst = true;
  try {
    for await (const chunk of steppedIn((work) => retriedNow.run(retried, work), chunks)) {
      if (isFirst && retried.length > 0) mark(chunk, retried);
      isFirst = false;
      yield chunk;
    }
  } catch (error) {
    throw retried.length === 0 ? error : failedCallWith(error, { retried });
  }
}

/**
 * One call of one provider, its retried attempts heard: `retried` is what they were billed, beside the answer or, when
 * the call fails, on an error of its own (`retriedOf`). Whoever knows the provider asked hears its attempts, so each is
 * recorded under it, once.
 */
export async function hearingRetries<T>(
  call: () => Promise<T>,
): Promise<{ readonly answer: T; readonly retried: readonly PartialSpend[] }> {
  const retried: PartialSpend[] = [];
  try {
    return { answer: await retriedNow.run(retried, call), retried };
  } catch (error) {
    throw retried.length === 0 ? error : failedCallWith(error, { retried });
  }
}
