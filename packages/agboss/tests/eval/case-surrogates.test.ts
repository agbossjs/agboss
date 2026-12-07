/** #885 — the hook the case generators call: a drafted case holds surrogates, and the kinds go to its provenance. */
import { describe, expect, it } from "vitest";
import { Email, Text, validate } from "../../src/dto/index.js";
import { PiiAction } from "../../src/pii/actions.js";
import { createSurrogates } from "../../src/pii/surrogate/index.js";
import { surrogatedCaseDraft, surrogatedSeedDraft } from "../../src/eval/case-surrogates.js";
import type { EvalCaseDraft } from "../../src/eval/case-from-execution.js";
import { EvalDraftSource } from "../../src/eval/seed/draft.js";

class Ask {
  @Text()
  text!: string;

  @Email({ sensitive: PiiAction.tokenize() })
  contact!: string;
}

class Refund {
  @Email({ sensitive: PiiAction.tokenize() })
  to!: string;
}

const draft: EvalCaseDraft = {
  name: "refund-from-prod",
  start: "desk-start",
  tenant: { tenantId: "acme", plan: "pro" },
  execution: { userId: "u-1" },
  history: [
    {
      start: "desk-start",
      input: { text: "hi", contact: "<contact:aa11bb>" },
      finish: "desk-finish",
      output: { text: "ok <email:aa11bb>" },
    },
  ],
  turns: [
    {
      input: { text: "Refund for <email:aa11bb>", contact: "<contact:aa11bb>" },
      pauses: [{ target: "approver", decision: { to: "<to:aa11bb>" }, actor: { id: "actor-1" } }],
    },
  ],
  required: [{ tool: "refund-tool", input: { to: "<to:aa11bb>" } }],
};

const options = { salt: "s", tenantId: "acme", traceId: "ex" } as const;

describe("#885: a drafted case through the surrogates", () => {
  const shapes = {
    starts: { "desk-start": Ask },
    tools: { "refund-tool": Refund },
    decisions: { approver: Refund },
  };

  it("one email is one surrogate in the history, the turn, the pause and the call", () => {
    const { draft: made, synthesizedPiiKinds } = surrogatedCaseDraft(
      draft,
      createSurrogates(options),
      shapes,
    );
    const address = (made.turns[0]?.input as Ask).contact;
    expect(address).toMatch(/^user-[0-9a-f]{6}@example\.invalid$/);
    expect(made.history[0]?.input).toEqual({ text: "hi", contact: address });
    expect(made.history[0]?.output).toEqual({ text: `ok ${address}` });
    expect(made.turns[0]?.input).toEqual({ text: `Refund for ${address}`, contact: address });
    expect(made.turns[0]?.pauses).toEqual([
      { target: "approver", decision: { to: address }, actor: { id: "actor-1" } },
    ]);
    expect(made.required).toEqual([{ tool: "refund-tool", input: { to: address } }]);
    expect(() => validate(Ask, made.turns[0]?.input)).not.toThrow();
    expect(synthesizedPiiKinds).toEqual(["email"]);
  });

  it("names, contexts and shape stay; the draft is not changed", () => {
    const before = JSON.stringify(draft);
    const { draft: made } = surrogatedCaseDraft(draft, createSurrogates(options), shapes);
    expect(JSON.stringify(draft)).toBe(before);
    expect(made.name).toBe("refund-from-prod");
    expect(made.tenant).toEqual({ tenantId: "acme", plan: "pro" });
    expect(made.execution).toEqual({ userId: "u-1" });
    expect(JSON.stringify(made)).not.toContain("aa11bb");
  });

  it("with no DTO known, the strings still lose their tokens", () => {
    const { draft: made } = surrogatedCaseDraft(draft, createSurrogates(options));
    expect(JSON.stringify(made)).not.toContain("<email:");
    expect(JSON.stringify(made)).toContain("contact-");
  });

  it("a seed draft: its input and the observed tool calls", () => {
    const { draft: made, synthesizedPiiKinds } = surrogatedSeedDraft(
      {
        name: "n",
        source: EvalDraftSource.Cassette,
        input: { text: "x", contact: "<contact:aa11bb>" },
        observed: {
          answer: "to <email:aa11bb>",
          toolCalls: [{ tool: "refund-tool", input: { to: "<to:aa11bb>" } }],
        },
        needs: [],
      },
      createSurrogates(options),
      { input: Ask, tools: { "refund-tool": Refund } },
    );
    const address = (made.input as Ask).contact;
    expect(made.observed?.answer).toBe(`to ${address}`);
    expect(made.observed?.toolCalls).toEqual([{ tool: "refund-tool", input: { to: address } }]);
    expect(synthesizedPiiKinds).toEqual(["email"]);
  });
});
