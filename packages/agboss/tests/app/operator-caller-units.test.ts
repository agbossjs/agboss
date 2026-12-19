/**
 * #1624 AC2: who an interrupt is for and who asked — checked before any store is read: a key's text for the tenant,
 * the owner and the operator, `anyOwner` only with an actor and without an owner; each refusal names its field.
 */
import { describe, expect, it } from "vitest";
import { ValidationError } from "../../src/core/error-families/effect-errors.js";
import { operatorCallerOf } from "../../src/app/operator-caller.js";

const OPERATOR = { id: "sre-oncall", orgId: "ops" };
const call = (options: Parameters<typeof operatorCallerOf>[2], tenantId = "default") =>
  operatorCallerOf("CancelOptions", tenantId, options);

const refusal = (run: () => unknown): ValidationError.DtoInvalid => {
  try {
    run();
  } catch (error) {
    if (error instanceof ValidationError.DtoInvalid) return error;
  }
  throw new Error("nothing was refused");
};

describe("operatorCallerOf", () => {
  it("an owner is the audit name and the access key, an operator the audit name, nobody none", () => {
    expect(call({ ownerId: "u-1" })).toEqual({ ownerId: "u-1", audit: "u-1", anyOwner: false });
    expect(call({ actor: OPERATOR })).toEqual({
      ownerId: undefined,
      audit: "sre-oncall",
      anyOwner: false,
    });
    expect(call({})).toEqual({ ownerId: undefined, audit: undefined, anyOwner: false });
    expect(call({ actor: OPERATOR, ownerId: "u-1" })).toEqual({
      ownerId: "u-1",
      audit: "sre-oncall",
      anyOwner: false,
    });
  });

  it("anyOwner with an actor and no owner reaches any owner's thread; false is no override", () => {
    expect(call({ actor: OPERATOR, anyOwner: true })).toEqual({
      ownerId: undefined,
      audit: "sre-oncall",
      anyOwner: true,
    });
    expect(call({ actor: OPERATOR, anyOwner: false }).anyOwner).toBe(false);
  });

  it.each([
    [{ anyOwner: true }, "anyOwner"],
    [{ anyOwner: true, ownerId: "u-1" }, "anyOwner"],
    [{ anyOwner: true, actor: OPERATOR, ownerId: "u-1" }, "anyOwner"],
  ])("%j is refused naming %s, the actor and the owner rule", (options, field) => {
    const error = refusal(() => call(options));

    expect(error.message).toContain(`${field}: anyOwner needs an actor`);
    expect(error.message).toContain("excludes ownerId");
    expect(error.message).toContain("invalid CancelOptions");
  });

  it("a blank operator id is refused naming actor.id", () => {
    expect(refusal(() => call({ actor: { id: " " } })).message).toBe(
      "invalid CancelOptions: actor.id: an operator is named by a non-blank id",
    );
    expect(refusal(() => call({ actor: { id: "" } })).message).toContain("actor.id");
  });

  it("an anyOwner that is no boolean is refused naming anyOwner", () => {
    const error = refusal(() => call({ actor: OPERATOR, anyOwner: "yes" as never }));

    expect(error.message).toBe("invalid CancelOptions: anyOwner: anyOwner is true or false");
    expect(refusal(() => call({ actor: OPERATOR, anyOwner: 1 as never })).message).toContain(
      "anyOwner",
    );
  });

  it("a tenant, an owner or an operator that is no key's text is refused", () => {
    expect(() => call({}, "bad\ntenant")).toThrow(ValidationError.DtoInvalid);
    expect(() => call({ ownerId: "bad\nowner" })).toThrow(ValidationError.DtoInvalid);
    expect(() => call({ actor: { id: "bad\nid" } })).toThrow(ValidationError.DtoInvalid);
    expect(() => call({ actor: { id: "ok", orgId: "bad\norg" } })).toThrow(
      ValidationError.DtoInvalid,
    );
  });
});
