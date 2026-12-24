/** #1626: what a model wrote is printed without what acts on a terminal, whole or in pieces, and its emoji stay whole. */
import { describe, expect, it } from "vitest";
import { ConversationStream, conversationText } from "../../src/cli/conversation-text.js";

/** The text, and what a person sees of it. */
const CASES: readonly (readonly [what: string, text: string, shown: string])[] = [
  ["a cleared screen and a colour", "a\u001b[2J\u001b[1;31mb\u001b[0m", "ab"],
  ["the one-character CSI", "a\u009b2Jb", "ab"],
  ["a sequence with an intermediate", "a\u001b[0 qb\u001b(Bc", "abc"],
  ["a full reset", "a\u001bcb", "ab"],
  ["a hyperlink, closed by BEL and by ST", "\u001b]8;;http://x\u0007a\u001b]8;;\u001b\\b", "ab"],
  ["a clipboard written by OSC 52", "a\u009d52;c;cm0=\u009cb", "ab"],
  [
    "the other strings",
    "a\u001bPq\u001b\\b\u0090q\u009cc\u001b_x\u0007d\u001b^x\u0007e\u001bXx\u0007f",
    "abcdef",
  ],
  ["a string nobody closed hides no line after it", "a\u001b]0;title\nb", "a\nb"],
  ["a string another sequence ends", "a\u001b]0;t\u001b[2Jb", "ab"],
  ["single controls", "a\r\u0007\b\u0000\u007f\u0085b\u009c", "ab"],
  ["the direction overridden or isolated", "a\u202e\u202a\u202c\u2066\u2067\u2069b", "ab"],
  ["line feeds and tabs stay", "a\n\tb\r\nc", "a\n\tb\nc"],
  [
    "an emoji of joined characters stays whole",
    "\u{1f469}\u200d\u{1f4bb} \u2764\ufe0f",
    "\u{1f469}\u200d\u{1f4bb} \u2764\ufe0f",
  ],
  [
    "the marks and joiners a language writes with stay",
    "\u05d0\u200f \u0645\u06cc\u200c\u062e",
    "\u05d0\u200f \u0645\u06cc\u200c\u062e",
  ],
  ["brackets and backslashes of a text are text", "a[2J ]0; \\ P_^", "a[2J ]0; \\ P_^"],
];

const step = { agent: "a", visit: 1, branch: "", attempt: 1 };

describe("#1626 the text of a conversation", () => {
  it.each(CASES)("%s", (_what, text, shown) => {
    expect(conversationText(text)).toBe(shown);
  });

  it.each(CASES)("streamed in any two pieces, and one unit at a time: %s", (_what, text, shown) => {
    const written = (pieces: readonly string[]): string => {
      const stream = new ConversationStream();
      return pieces.map((piece) => stream.next(step, piece)).join("");
    };
    for (let at = 0; at <= text.length; at += 1)
      expect(written([text.slice(0, at), text.slice(at)]), `cut at ${String(at)}`).toBe(shown);
    expect(written(Array.from(text))).toBe(shown);
  });

  it("a text is written as it comes: only an unfinished sequence waits", () => {
    const stream = new ConversationStream();

    expect(stream.next(step, "The answer ")).toBe("The answer ");
    expect(stream.next(step, "is\u001b[3")).toBe("is");
    expect(stream.next(step, "1m 42")).toBe(" 42");
  });

  it("the unfinished sequence of one step takes nothing from another's text", () => {
    const stream = new ConversationStream();

    expect(stream.next(step, "a\u001b]0;")).toBe("a");
    for (const other of [
      { ...step, agent: "b" },
      { ...step, visit: 2 },
      { ...step, branch: "left" },
      { ...step, attempt: 2 },
    ])
      expect(stream.next(other, "seen")).toBe("seen");
    expect(stream.next(step, "title\u0007b")).toBe("b");
  });
});
