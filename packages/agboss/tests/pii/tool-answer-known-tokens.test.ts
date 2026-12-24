/** A value the execution has a token of keeps it in a tool's answer and in its files, through the rotation of the key too. */
import { describe, expect, it } from "vitest";
import { fileMaskOf } from "../../src/files/file-mask.js";
import { closedResult } from "../../src/graph/agent-loop/tool-pii.js";
import { PiiAction } from "../../src/pii/actions.js";
import { PiiKind } from "../../src/pii/kinds.js";
import type { PiiPolicyMeta } from "../../src/pii/pii-policy.decorator.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import { tokenOf } from "../../src/pii/tokens.js";
import { kilobytes } from "../../src/units/index.js";

const CUSTOMER = "zoe-7";
const EMAIL = "zoe@example.com";
const OTHER = "ann@example.com";

const setUnder = (key: string, previousKey?: string) => {
  const meta: PiiPolicyMeta = {
    name: "tokens-pii-policy",
    description: "emails",
    rules: [PiiKind.Email.tokenize()],
    deps: [],
  };
  const keys = previousKey === undefined ? { key } : { key, previousKey };
  const policy = runtimePolicyOf({ meta, instance: {}, ...keys });
  const value = { value: CUSTOMER, label: "user-id", action: PiiAction.tokenize() };
  return new PiiPolicySet([policy], key, [value], key, {
    fieldKey: previousKey,
    rootKey: previousKey,
  });
};

const answer = (text: string) => ({ kind: "ok", value: text }) as const;

describe("a tool's answer that holds a value the execution has a token of", () => {
  it("keeps the token made under the key that is rotated out", async () => {
    const held = {
      [tokenOf("email", EMAIL, "old", {})]: EMAIL,
      [tokenOf("user-id", CUSTOMER, "old", {})]: CUSTOMER,
    };

    const closed = await closedResult(
      setUnder("new", "old"),
      undefined,
      answer(`${CUSTOMER} is ${EMAIL}`),
      kilobytes(1),
      held,
    );

    expect(closed.piiTokens).toEqual(held);
  });

  it("never gives a new value the token that stands for another one", async () => {
    const token = tokenOf("email", EMAIL, "key", {});

    const closed = await closedResult(
      setUnder("key"),
      undefined,
      answer(`write to ${EMAIL}`),
      kilobytes(1),
      { [token]: OTHER },
    );

    expect(closed.piiTokens).not.toHaveProperty([token]);
    expect(Object.values(closed.piiTokens)).toEqual([EMAIL]);
  });
});

describe("the mask of a file while the key is rotated", () => {
  it("names what the same mask was called under the key that is rotated out", () => {
    const mask = fileMaskOf(setUnder("new", "old"), {});
    const before = fileMaskOf(setUnder("old"), {});

    expect(mask?.previousPolicyHash).toBe(before?.policyHash);
    expect(mask?.previousRedactionDigestOf?.([CUSTOMER])).toBe(
      before?.redactionDigestOf([CUSTOMER]),
    );
  });

  it("names none when no key is rotated", () => {
    const mask = fileMaskOf(setUnder("key"), {});

    expect(mask?.previousPolicyHash).toBeUndefined();
    expect(mask?.previousRedactionDigestOf?.([])).toBeUndefined();
  });
});
