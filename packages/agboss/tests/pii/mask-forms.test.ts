/** What the masker writes is told again by its one definition (`pii/mask-forms.ts`): each writer's own output is the case. */
import { describe, expect, it } from "vitest";
import { fieldLabelOf } from "../../src/dto/redact.js";
import { MASK_FAILED } from "../../src/pii/detector-timeout.js";
import { PiiKind } from "../../src/index.js";
import {
  hasAlikeMask,
  hasMaskLeft,
  PLACEHOLDER_FORM,
  TOKEN_FORM,
} from "../../src/pii/mask-forms.js";
import { kindPlaceholder, partReplaced } from "../../src/pii/replacement.js";
import { labelOfPolicy } from "../../src/pii/runtime-policy.js";
import { tokenOf } from "../../src/pii/tokens.js";

const LABELS = [
  ...["userId", "national_id", "_private", "$ref", "größe", "card2Token", "IBAN", "x"].map(
    fieldLabelOf,
  ),
  ...["employee-token-pii-policy", "3ds-card-pii-policy"].map(labelOfPolicy),
  PiiKind.IsraeliId.id,
  PiiKind.Email.id,
];

describe("the forms a mask leaves", () => {
  it.each(LABELS)("a placeholder and a token labelled %s, alone and within a text", (label) => {
    const placeholder = kindPlaceholder(label);
    const token = tokenOf(label, "ann@acme.io", "a-key", {});

    for (const text of [placeholder, `for ${placeholder}, please`]) {
      expect(hasAlikeMask(text)).toBe(true);
      expect(new RegExp(PLACEHOLDER_FORM, "u").exec(text)?.[1]).toBe(label);
    }
    for (const text of [token, `for ${token}, please`]) {
      expect(hasMaskLeft(text)).toBe(true);
      // a token tells two values apart
      expect(hasAlikeMask(text)).toBe(false);
      expect(new RegExp(TOKEN_FORM, "u").exec(text)?.[1]).toBe(label);
    }
  });

  it.each([
    partReplaced("4242 4242 4242 4242", { keepLast: 4 }),
    partReplaced("dana@acme.com", { keepDomain: true }),
    partReplaced("order 77", { pattern: /\d+/ }),
    MASK_FAILED,
  ])("a value hidden in part, or whose mask failed: %s", (text) => {
    expect(hasAlikeMask(text)).toBe(true);
    expect(hasMaskLeft(text)).toBe(true);
  });

  it.each([
    "",
    "2 < 3 > 1",
    "Ann <ann@acme.io>",
    "<https://acme.io>",
    "a <= b",
    "<>",
    "<10>",
    "<10:123456>",
  ])("nothing in %j", (text) => {
    expect(hasMaskLeft(text)).toBe(false);
  });
});
