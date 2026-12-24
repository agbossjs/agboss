/**
 * #1618 AC3: a refusal of a text longer than the model takes, in each provider's own words, cuts nothing;
 * any other error is not one. Review 0.1.4 M-3: it is the caller's input refused — `model.unsupported-input` of
 * a `text` part, never a `ConfigError` (the driver's configuration).
 */
import { describe, expect, it } from "vitest";
import { ModelCallError } from "../../../src/models/circuit-breaker.js";
import { isFailoverError } from "../../../src/models/failover-error.js";
import { tooLongRefusalOf } from "../../../src/models/embeddings/embedding-wire.js";

const CALL = { dialect: "d", provider: "p", model: "m" };
const refusal = (message: unknown, status: unknown = 400) => ({ status, message });

describe("#1618 AC3: a text too long for the model", () => {
  it.each([
    "Input is too long for requested model.",
    "too many tokens in the input",
    "The input exceeds the context window",
    "maximum input length is 8192 tokens",
    "This model's maximum context length is 8192 tokens",
    "maximum number of tokens is 512",
    "max tokens reached",
    "max input tokens: 512",
    "maximum tokens exceeded",
    "max length 2048",
    "maximum length of input",
    "the text would be truncated",
    "TRUNCATION is off",
  ])("%s: a refusal that cuts nothing", (message) => {
    const error = refusal(message);

    const refused = tooLongRefusalOf(error, { dialect: "the-dialect", provider: "p", model: "m" });

    expect(refused).toBeInstanceOf(ModelCallError);
    expect(refused).toMatchObject({
      code: "model.unsupported-input",
      provider: "p",
      model: "m",
      kind: "text",
      mediaType: "text/plain",
    });
    expect(refused?.message).toBe(
      `model.unsupported-input: the-dialect: a text is longer than the model takes, and none is cut (${message})`,
    );
    expect(refused?.cause).toBe(error);
    expect(isFailoverError(refused, undefined)).toBe(false);
  });

  it("quotes at most 200 characters of the provider's message", () => {
    const message = `too long ${"x".repeat(300)}`;

    expect(tooLongRefusalOf(refusal(message), CALL)?.message).toBe(
      `model.unsupported-input: d: a text is longer than the model takes, and none is cut (${message.slice(0, 200)})`,
    );
  });

  it.each([
    [refusal("too long", 413)],
    [refusal("too long", "400")],
    [refusal(undefined)],
    [refusal(42)],
    // a message that is no text is none, even one whose text would say so
    [refusal({ toString: () => "too long" })],
    [refusal("a model that does not exist")],
    [refusal("maximum batch")],
    [refusal("max size")],
    [refusal("too short")],
    [refusal("long input")],
    [{}],
  ])("%j is not one", (error) => {
    expect(tooLongRefusalOf(error, CALL)).toBeUndefined();
  });
});
