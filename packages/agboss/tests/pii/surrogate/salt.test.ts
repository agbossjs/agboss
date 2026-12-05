/** #885 — the project's surrogate salt: derived from the application's name, overridable, never the PII secret. */
import { describe, expect, it } from "vitest";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { surrogateSaltFingerprint, surrogateSaltOf } from "../../../src/pii/surrogate/salt.js";

describe("#885: the surrogate salt", () => {
  it("is sha256 of the label and the application's name, the same on every call", () => {
    expect(surrogateSaltOf("shop")).toBe(surrogateSaltOf("shop"));
    expect(surrogateSaltOf("shop")).toMatch(/^[0-9a-f]{64}$/);
    expect(surrogateSaltOf("shop")).not.toBe(surrogateSaltOf("desk"));
  });

  it("is the committed override when there is one, trimmed", () => {
    expect(surrogateSaltOf("shop", "  my-salt\n")).toBe("my-salt");
  });

  it("refuses an empty override, by its code", () => {
    expect(() => surrogateSaltOf("shop", " \n")).toThrow(ConfigError.EvalCase);
    expect(() => surrogateSaltOf("shop", " \n")).toThrow(/\[eval\.surrogate-salt-empty\]/);
  });

  it("has a fingerprint of 16 hex digits that names the salt and does not show it", () => {
    const salt = surrogateSaltOf("shop");
    const fingerprint = surrogateSaltFingerprint(salt);
    expect(fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(salt).not.toContain(fingerprint);
    expect(surrogateSaltFingerprint("other")).not.toBe(fingerprint);
  });
});
