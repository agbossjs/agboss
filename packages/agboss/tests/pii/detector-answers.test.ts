/** Review 0.1.4 (E3): an answer of a project's detector that is no list of ranges inside the text is a failure, never "nothing found". */
import { describe, expect, it } from "vitest";
import { PiiAction } from "../../src/index.js";
import { HumanMessage } from "../../src/langchain-adapter/messages.js";
import { MASK_FAILED } from "../../src/pii/detector-timeout.js";
import { maskForModel } from "../../src/pii/model-boundary.js";
import { observabilityMaskOf } from "../../src/pii/observability-mask.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";

const TEXT = "Alice pays";
const setOf = (answer: () => unknown): PiiPolicySet =>
  new PiiPolicySet(
    [
      runtimePolicyOf({
        meta: { name: "person-pii-policy", action: PiiAction.mask(), deps: [] },
        instance: { findMatches: answer },
        key: "k",
      }),
    ],
    "field-key",
  );

describe.each<[string, () => unknown]>([
  ["no numbers", () => [{ start: Number.NaN, end: Number.NaN }]],
  ["a part of a character", () => [{ start: 0, end: 2.5 }]],
  ["null in a list", () => [null]],
  ["no fields", () => [{}]],
  ["a range before the text", () => [{ start: -1, end: 3 }]],
  ["a range past the text", () => [{ start: 0, end: TEXT.length + 1 }]],
  ["a range backwards", () => [{ start: 3, end: 1 }]],
  ["nothing", () => undefined],
  [
    "a generator",
    function* () {
      yield { start: 0, end: 5 };
    },
  ],
])("%s", (_name, answer) => {
  it("fails closed for an observer, the log and the model", async () => {
    for (const given of [answer, () => Promise.resolve(answer())]) {
      const mask = observabilityMaskOf(setOf(given));
      expect(await mask.value({ note: TEXT })).toEqual({ [MASK_FAILED]: MASK_FAILED });
      expect(mask.text(TEXT)).toBe(MASK_FAILED);
      await expect(maskForModel(setOf(given), [new HumanMessage(TEXT)], {})).rejects.toMatchObject({
        message: expect.stringContaining("no list of ranges inside the text") as string,
      });
    }
  });
});

it("a list of ranges is taken as it is", async () => {
  expect(await observabilityMaskOf(setOf(() => [{ start: 0, end: 5 }])).value(TEXT)).toBe(
    "<person> pays",
  );
  expect(await observabilityMaskOf(setOf(() => [])).value(TEXT)).toBe(TEXT);
});
