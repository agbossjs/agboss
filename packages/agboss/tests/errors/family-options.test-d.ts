/**
 * #1609, at compile time: a variant's constructor takes its facts as an object. A text in their place was accepted — every key of
 * the options is optional, and the empty part of the type kept TypeScript's weak-type check off — and the reason in it was lost.
 */
import { describe, it } from "vitest";
import { ConfigError, LimitError, StepError } from "../../src/index.js";

describe("#1609: a variant's constructor", () => {
  it("takes no text in place of its options", () => {
    // @ts-expect-error a text is no options: write { message }
    new ConfigError.ModelProvider("the reason");
    // @ts-expect-error a text is no options, of a variant with facts of its own either
    new LimitError.Budget("the reason");
    // @ts-expect-error a text is no options
    new StepError.FileMaskingFailed("the reason");
  });

  it("takes an object, or nothing where every fact is optional", () => {
    new ConfigError.ModelProvider({ message: "the reason" });
    new ConfigError.ModelProvider();
  });
});
