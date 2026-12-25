import { describe, expect, it } from "vitest";
import { misfitOf } from "../../src/channels/answer-fit.js";
import { Nested, Text } from "../../src/dto/index.js";
import { validate } from "../../src/dto/schema.js";

/** #1614: an answer another build accepted fits this one only when this one's form takes all of it. */

class LimitDto {
  @Text({ prompt: "the currency" })
  currency!: string;
}

class ReviewDto {
  @Text({ prompt: "the verdict" })
  verdict!: string;
  @Nested(LimitDto, { prompt: "the limit", optional: true })
  limit?: LimitDto;
}

const misfit = (decision: unknown): string | undefined =>
  misfitOf(decision, (given) => validate(ReviewDto, given));

describe("misfitOf", () => {
  it("is nothing for an answer the form takes whole, an absent optional field given as undefined included", () => {
    expect(misfit({ verdict: "yes", limit: { currency: "EUR" } })).toBeUndefined();
    expect(misfit({ verdict: "yes", limit: undefined, note: undefined })).toBeUndefined();
    expect(misfit(validate(ReviewDto, { verdict: "yes" }))).toBeUndefined();
  });

  it("names each field the form does not know, at any depth, and never its value", () => {
    const why = misfit({ verdict: "yes", note: "secret", limit: { currency: "EUR", most: 7 } });

    expect(why).toContain("note");
    expect(why).toContain("limit.most");
    expect(why).not.toContain("secret");
  });

  it("says why the form refuses it", () => {
    expect(misfit({ limit: { currency: "EUR" } })).toContain("verdict");
  });
});
