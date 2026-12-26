import type { ExecutionStreamEvent } from "@agboss/core/internal";

/**
 * The text of a conversation on a person's terminal (#1626): `agboss chat` and `agboss run` print what a model wrote, and a model
 * repeats what a page, a mail or a tool told it. What acts on a terminal is taken out — the control characters (C0 but for the
 * line feed and the tab, DEL, C1), a whole escape sequence (a cleared screen, a colour, a hyperlink, a clipboard written by
 * OSC 52) and what overrides the direction of the text (U+202A–202E, U+2066–2069). The rest is the author's: the joiners and
 * variation selectors that make one emoji of several characters stay. Everything else the CLI prints is `printable`.
 */

const ESC = "\u001b";
/** ESC [ or its one-character form, the parameters and the intermediates: all but the final character. */
const CONTROL = `(?:${ESC}\\[|\u009b)[0-?]*[ -/]*`;
/** What begins a string for the terminal: OSC, DCS, SOS, PM or APC, as ESC and a character or as one. */
const STRING_START = `(?:${ESC}[\\]PX^_]|[\u0090\u0098\u009d-\u009f])`;
/** A string runs to BEL, ST or the next escape; a line feed ends it too, so an open one hides no line after it. */
const STRING = `${STRING_START}[^\u0007\u009c${ESC}\n]*`;
const SHORT = `${ESC}[ -/]*`;

const SEQUENCE = new RegExp(
  `${CONTROL}[@-~]|${STRING}(?:\u0007|\u009c|${ESC}\\\\)?|${SHORT}[0-~]`,
  "gu",
);
const UNFINISHED = new RegExp(
  `(?:${CONTROL}|${STRING}${ESC}?|${SHORT})$`,
  // Stryker disable next-line StringLiteral: every character class is in 0x00-0x9F, so u changes no match
  "u",
);
const STRING_BODY = new RegExp(
  `^(${STRING_START})[^${ESC}]*`,
  // Stryker disable next-line StringLiteral: every character class is in 0x00-0x9F, so u changes no match
  "u",
);
const ACTING = /[^\P{Cc}\n\t]|[\u202a-\u202e\u2066-\u2069]/gu;

/** `text`, whole, without what acts on a terminal. */
export const conversationText = (text: string): string =>
  text.replace(SEQUENCE, "").replace(ACTING, "");

/** A streamed text: an escape sequence may come in several pieces, and no piece of it is shown. */
class StreamedText {
  #held = "";

  /** What of the text so far is to be written now. */
  next(delta: string): string {
    const text = this.#held + delta;
    const unfinished = UNFINISHED.exec(text)?.[0] ?? "";
    // of a string only its beginning is kept: the rest of it is never shown, however long it gets
    this.#held = unfinished.replace(STRING_BODY, "$1");
    return conversationText(text.slice(0, text.length - unfinished.length));
  }
}

type Step = ExecutionStreamEvent["step"];

/** The streamed text of an execution: branches write at the same time, so each step has its own unfinished sequence. */
export class ConversationStream {
  readonly #steps = new Map<string, StreamedText>();

  next(step: Step, delta: string): string {
    const key = JSON.stringify([step.agent, step.visit, step.branch, step.attempt]);
    const text = this.#steps.get(key) ?? new StreamedText();
    this.#steps.set(key, text);
    return text.next(delta);
  }
}
