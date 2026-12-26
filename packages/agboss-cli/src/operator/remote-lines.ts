/** The lines of a streamed answer of the control plane (#1626): bounded one by one, and cut when nothing comes for too long. */

/** Aborts a request when nothing was read of it for `limitMs`, or when `stop` does. */
export class IdleLimit {
  readonly #limit = new AbortController();
  readonly signal: AbortSignal;
  #timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly limitMs: number,
    stop?: AbortSignal,
  ) {
    this.signal =
      stop === undefined ? this.#limit.signal : AbortSignal.any([this.#limit.signal, stop]);
    this.touch();
  }

  /** Something came: the silence starts again. */
  touch(): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#limit.abort();
    }, this.limitMs);
  }

  release(): void {
    clearTimeout(this.#timer);
  }
}

/** A line longer than any the control plane writes: the stream is not read further. */
export class LineTooLongError extends Error {}

/** The lines of the answer's body, without their ends; a last line with no end is a line too. */
export async function* linesOf(
  response: Response,
  idle: IdleLimit,
  maxLength: number,
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
    idle.touch();
    const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    // Stryker disable next-line StringLiteral: split() always returns at least one element so pop() is never undefined
    rest = lines.pop() ?? "";
    if (rest.length > maxLength) throw new LineTooLongError();
    for (const line of lines) {
      if (line.length > maxLength) throw new LineTooLongError();
      yield line;
    }
  }
  const last = rest + decoder.decode();
  if (last.length > maxLength) throw new LineTooLongError();
  if (last !== "") yield last;
}
