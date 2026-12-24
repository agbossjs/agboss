/** Review 0.1.4 (E3): an answer of a project's detector that is no list of ranges inside the text is a failure, never "nothing found". */
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { PiiError } from "../../src/core/error-families/limit-errors.js";
import { PiiKind } from "../../src/pii/kinds.js";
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

describe("an error of the project's own code never reaches the caller: it may quote the text", () => {
  const thrown = (error: unknown) => () => {
    throw error;
  };
  const errors: [string, () => unknown][] = [
    ["thrown", thrown(new Error(`saw ${TEXT}`, { cause: TEXT }))],
    ["rejected", () => Promise.reject(new Error(`saw ${TEXT}`))],
    ["a text", thrown(TEXT)],
    ["one of the framework's", thrown(new PiiError.DetectionFailed({ message: TEXT, usage: [] }))],
    [
      "of a range that is read",
      () => [Object.defineProperty({ end: 3 }, "start", { get: thrown(new Error(TEXT)) })],
    ],
  ];
  const caught = (run: Promise<unknown>): Promise<unknown> =>
    run.then(
      () => undefined,
      (error: unknown) => error,
    );

  it.each(errors)("%s: the error names the policy", async (_name, answer) => {
    const error = await caught(maskForModel(setOf(answer), [new HumanMessage(TEXT)], {}));

    expect(error).toBeInstanceOf(PiiError.DetectionFailed);
    expect(String(error)).toContain("person-pii-policy");
    expect(inspect(error, { depth: 9, showHidden: true })).not.toContain(TEXT);
    expect(await observabilityMaskOf(setOf(answer)).value(TEXT)).toBe(MASK_FAILED);
  });

  it("a refusal text's error too", async () => {
    const policy = runtimePolicyOf({
      meta: { name: "card-pii-policy", rules: [PiiKind.CardNumber.block()], deps: [] },
      instance: { refusal: thrown(new Error(`saw ${TEXT}`)) },
      key: "k",
    });
    const error = await caught(policy.refusalOf(PiiKind.CardNumber, PiiAction.block()));

    expect(error).toBeInstanceOf(PiiError.DetectionFailed);
    expect(inspect(error, { depth: 9 })).not.toContain(TEXT);
  });
});
