/** #1518 AC3: a thoughtSignature rides on its tool call with the model that signed it, and only that model gets it back. */
import type { ToolCall } from "../../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { signatureFor, signedCall } from "../../../src/models/gemini/gemini-signature.js";

const call: ToolCall = { name: "lookup", args: {}, id: "c1", type: "tool_call" };
const heldBy = (held: unknown): ToolCall => ({ ...call, gemini: held }) as ToolCall;

describe("#1518: the signature of a tool call", () => {
  it("a call is signed with the signature and the id of the model, and read back by that model, under any name of it", () => {
    const signed = signedCall(call, "SIG", "models/gemini-3-pro");

    expect(signed).toEqual({ ...call, gemini: { thoughtSignature: "SIG", model: "gemini-3-pro" } });
    expect(signatureFor(signed, "gemini-3-pro")).toBe("SIG");
    expect(signatureFor(signed, "models/gemini-3-pro")).toBe("SIG");
  });

  it("a part with no signature leaves the call as it is", () => {
    expect(signedCall(call, undefined, "gemini-3-pro")).toBe(call);
    expect(signedCall(call, undefined, "gemini-3-pro")).not.toHaveProperty("gemini");
  });

  it.each([
    ["a call another model signed", heldBy({ thoughtSignature: "SIG", model: "gemini-2.5-pro" })],
    ["a call that was never signed", call],
    ["a signature that is no text", heldBy({ thoughtSignature: 5, model: "gemini-3-pro" })],
    ["a signature that is missing", heldBy({ model: "gemini-3-pro" })],
    ["a model that is no text", heldBy({ thoughtSignature: "SIG", model: 3 })],
    ["a held value that is no object", heldBy("SIG")],
    ["a held value that is a list", heldBy(["SIG", "gemini-3-pro"])],
    ["a held value that is null", heldBy(null)],
  ])("%s has none to send", (_name, held) => {
    expect(signatureFor(held, "gemini-3-pro")).toBeUndefined();
  });
});
