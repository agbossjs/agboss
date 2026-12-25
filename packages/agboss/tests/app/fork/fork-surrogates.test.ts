/**
 * #1621 — which fields of the state a fork starts from were masked: named by path, each kind of mask, whether a surrogate
 * could stand for it, and never its value.
 */
import { describe, expect, it } from "vitest";
import { maskedStateOf } from "../../../src/app/fork-surrogates.js";
import type { ForkRehydrated } from "../../../src/app/fork-types.js";
import { MASK_FAILED } from "../../../src/pii/detector-timeout.js";
import { asFixture } from "../../helpers/as-fixture.js";

type State = Pick<ForkRehydrated, "startInput" | "scope" | "outdatedValues">;

const stateOf = (value: unknown, scope: object = {}, outdatedValues: object[] = []): State =>
  asFixture<State>({ startInput: value, scope, outdatedValues });

describe("#1621: the masked fields of a fork's state", () => {
  it("nothing masked: none is named, whatever type a value is of", () => {
    const value = () => ({ a: "text < 5", n: 1, none: null, at: new Date(5), list: [{ b: true }] });

    expect(maskedStateOf(stateOf(value()), stateOf(value()))).toEqual({
      maskedFields: [],
      hasRedactedFields: false,
    });
  });

  it("each replaced value by its path: of the input, of the scope, of an outdated value", () => {
    const kept = stateOf(
      { list: [{ mail: "<email>" }, { mail: "x" }] },
      { PayDto: { value: { payer: "<email:7f3a91>", order: "o" } } },
      [{ slot: "OldDto", value: "<email>" }],
    );
    const forked = stateOf(
      { list: [{ mail: "a@example.com" }, { mail: "x" }] },
      { PayDto: { value: { payer: "b@example.com", order: "o" } } },
      [{ slot: "OldDto", value: "c@example.com" }],
    );

    expect(maskedStateOf(kept, forked)).toEqual({
      maskedFields: ["input.list[0].mail", "scope.PayDto.payer", "outdated.OldDto"],
      hasRedactedFields: false,
    });
  });

  it.each([
    ["a placeholder of a label nothing makes values for", "<loyalty-card>"],
    ["a token of one, inside a text", "card <loyalty-card:7f3a91> of hers"],
    ["a placeholder with an underscore", "<card_token>"],
    ["a token with one", "card <card_token:7f3a91> of hers"],
    ["a partial mask", "•••• 4242"],
    ["a partly hidden address", "d•••@acme.com"],
    ["a mask that failed", MASK_FAILED],
    ["a summary", { $summary: { length: 5 } }],
  ])("%s stays hidden, is named and said to be redacted", (_what, value) => {
    const state = stateOf({ card: value });

    expect(maskedStateOf(state, state)).toEqual({
      maskedFields: ["input.card"],
      hasRedactedFields: true,
    });
  });

  it("a file kept without its bytes is one field, whatever its stub is made of", () => {
    const file = { mediaType: "image/png", size: 3, source: "inline" };

    expect(
      maskedStateOf(stateOf({ photo: file }), stateOf({ photo: { ...file, inline: "AAAA" } })),
    ).toEqual({ maskedFields: ["input.photo"], hasRedactedFields: false });
  });
});
