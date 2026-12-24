import { PiiActionKind, type AnyPiiAction } from "./actions.js";
import type { PiiKind } from "./kinds.js";
import type { PiiMatch } from "./pii-policy.decorator.js";
import { kindPlaceholder, partReplaced } from "./replacement.js";
import { writtenAs, type WrittenValue } from "./written-text.js";
import { tokenOf, type PiiTokenMap } from "./tokens.js";

/**
 * One value found in a text and what to do with it: its range, its label (`email`, or a project
 * detector's name without `-pii-policy`), the kind when a rule named one, the action, and the
 * policy (with its HMAC key) that found it.
 */
export interface PiiFinding extends PiiMatch {
  readonly label: string;
  readonly kind?: PiiKind;
  readonly action: AnyPiiAction;
  readonly policy: string;
  readonly key: string;
  /** The key `key` rotates from (`previousSecret`): a token a thread holds under it is kept. */
  readonly previousKey?: string | undefined;
  /** Found in the name of an object's field: its refusal names the rule, never the key (`keyRefusalOf`). */
  readonly isInKey?: true;
  /** The value itself, when the text writes it with escapes: a token stands for the value, not for its spelling. */
  readonly written?: WrittenValue | undefined;
  /** The more specific detector wins a tie (lower first). */
  readonly rank: number;
}

/** A text with its findings applied: the new tokens it made and what a block rule matched. */
export interface MaskedText {
  readonly text: string;
  /** Tokens this text introduced (token → value): the `piiTokens` the boundary writes. */
  readonly tokens: Record<string, string>;
  /** Findings of `block` rules: shown as `<kind>`; the boundary refuses on them. */
  readonly blocked: readonly PiiFinding[];
}

function replacementOf(
  finding: PiiFinding,
  value: string,
  known: Record<string, string>,
  isPlaceholder: boolean,
): { readonly text: string; readonly token?: string } {
  switch (finding.action.kind) {
    // #1713: a text that must mask the same way in every run (what an embedding reads) holds no token
    case PiiActionKind.Tokenize: {
      if (isPlaceholder) return { text: kindPlaceholder(finding.label) };
      const token = tokenOf(finding.label, value, finding.key, known, finding.previousKey);
      return { text: token, token };
    }
    case PiiActionKind.MaskPart:
      return {
        text: writtenAs(partReplaced(value, finding.action.part), finding.written?.depth ?? 0),
      };
    case PiiActionKind.Mask:
    case PiiActionKind.Block:
      return { text: kindPlaceholder(finding.label) };
  }
}

/**
 * Applies the findings (already without overlaps) to the text, right to left. `isPlaceholder`: a value
 * to tokenize is its kind's placeholder instead (`<email>`, #1713) — no token, the same in every run.
 */
export function maskedText(
  text: string,
  findings: readonly PiiFinding[],
  known: PiiTokenMap,
  isPlaceholder = false,
): MaskedText {
  const tokens: Record<string, string> = {};
  const all: Record<string, string> = { ...known };
  const blocked = findings.filter((item) => item.action.kind === PiiActionKind.Block);
  // from the last to the first; joined once, so a text of many values is copied once
  const parts: string[] = [];
  let shownFrom = text.length;
  for (const finding of [...findings].sort((first, second) => second.start - first.start)) {
    const value = finding.written?.value ?? text.slice(finding.start, finding.end);
    const replacement = replacementOf(finding, value, all, isPlaceholder);
    if (replacement.token !== undefined) {
      tokens[replacement.token] = value;
      all[replacement.token] = value;
    }
    parts.push(text.slice(finding.end, shownFrom), replacement.text);
    shownFrom = finding.start;
  }
  parts.push(text.slice(0, shownFrom));
  return { text: parts.reverse().join(""), tokens, blocked };
}
