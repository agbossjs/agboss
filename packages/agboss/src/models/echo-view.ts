/**
 * How the secrets found in an answer are shown (#1619): as a mark where the answer tells an error, as they came where the model
 * wrote them. An accepted answer is read event by event, and one may say last that it is an error: from the first secret on, what
 * is left of its event is held back until that is known. Nothing else waits, and no reader could use an event before its end.
 */

const SCRUBBED = "[key]";

/** Shows a text that comes in pieces, the secrets in it told apart: what each piece lets out. */
export interface EchoView {
  text(text: string): string;
  secret(secret: string): string;
  /** What was held back when the text ends. */
  end(): string;
}

/** An error's text: no secret is shown. */
export const ERROR_VIEW: EchoView = {
  text: (text) => text,
  secret: () => SCRUBBED,
  end: () => "",
};

/** How an accepted answer tells an error: the event's name, or an `error` that holds something. */
const TOLD_ERROR = /(?:^|\n)event:\s*error|"type"\s*:\s*"error"|"error"\s*:\s*[{"]/;
/** Longer than any spelling of the mark with sensible white space: what is kept to find one cut by its chunks. */
const MARK_WINDOW = 64;
/** The blank line that ends an event. */
const EVENT_END = /\r?\n\r?\n/g;
/** The most of an event that is held back; a longer one goes on as it was written. */
const MOST_HELD = 64 * 1024;

/** The end of an event, from its first secret on: as it was written, and as an error shows it. */
interface Held {
  readonly written: string;
  readonly clean: string;
}

/** An accepted answer's events: an error is told in one, and the next begins anew. */
export class EventsView implements EchoView {
  #isError = false;
  /** The end of the event so far, where a mark may have begun. */
  #tail = "";
  #held: Held | undefined;

  text(text: string): string {
    const seen = this.#tail + text;
    const start = this.#tail.length;
    let shown = "";
    let from = 0;
    for (const end of [...seen.matchAll(EVENT_END)].map((at) => at.index + at[0].length)) {
      shown += this.#part(seen.slice(from, end), seen.slice(Math.max(from, start), end));
      // the event ended and never said that it was an error
      shown += this.#released("written");
      this.#isError = false;
      from = end;
    }
    const open = seen.slice(from);
    this.#tail = open.slice(-MARK_WINDOW);
    return shown + this.#part(open, seen.slice(Math.max(from, start)));
  }

  secret(secret: string): string {
    // a secret is no part of a mark, nor the start of a line
    this.#tail = SCRUBBED;
    if (this.#isError) return SCRUBBED;
    return this.#hold(secret, SCRUBBED);
  }

  end(): string {
    return this.#released("written");
  }

  /** `text`, the last of what is known of its event, `event`: shown, or held with what is held of it already. */
  #part(event: string, text: string): string {
    this.#isError ||= TOLD_ERROR.test(event);
    if (this.#isError) return this.#released("clean") + text;
    return this.#held === undefined ? text : this.#hold(text, text);
  }

  #hold(written: string, clean: string): string {
    const held = this.#held ?? { written: "", clean: "" };
    this.#held = { written: held.written + written, clean: held.clean + clean };
    return this.#held.written.length > MOST_HELD ? this.#released("written") : "";
  }

  #released(as: keyof Held): string {
    const text = this.#held?.[as] ?? "";
    this.#held = undefined;
    return text;
  }
}
