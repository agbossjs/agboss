/**
 * Unit tests for surviving mutants in `src/operator/remote-answer.ts` and `src/operator/remote-stream.ts`.
 */
import { describe, expect, it } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { CliError } from "../../src/cli/errors.js";
import {
  answeredOf,
  ApplicationRefusal,
  bareRefusalOf,
  envelopeOf,
  failureOf,
  openErasureOf,
  revived,
  type Envelope,
} from "../../src/operator/remote-answer.js";
import { kindLineOf } from "../../src/operator/remote-stream.js";

describe("revived", () => {
  it("revives only valid ISO UTC instants on allowed date fields, not text fields", () => {
    const iso = "2026-01-02T03:04:05Z";
    expect(revived("createdAt", iso)).toBeInstanceOf(Date);
    expect(revived("createdAt", "2026-01-02T03:04:05.123Z")).toBeInstanceOf(Date);
    expect(revived("createdAt", 123)).toBe(123);
    const coercible = { toString: () => iso };
    expect(revived("createdAt", coercible)).toBe(coercible);
    expect(revived("createdAt", `x${iso}`)).toBe(`x${iso}`);
    expect(revived("createdAt", `${iso}x`)).toBe(`${iso}x`);
    expect(revived("xat", iso)).toBe(iso);
    expect(revived("xcreatedAt1", iso)).toBe(iso);
    expect(revived("createdAtExtra", iso)).toBe(iso);
    expect(revived("startedAt", iso)).toBe(iso);
    expect(revived("endedAt", iso)).toBe(iso);
  });
});

describe("ApplicationRefusal & openErasureOf", () => {
  it("sets name, validates pauseIds and executionIds strictly, and omits invalid fields", () => {
    const refusal = new ApplicationRefusal("c", "m", ["p1"], { jobId: "j1", total: 2 });
    expect(refusal.name).toBe("ApplicationRefusal");

    expect(openErasureOf(undefined)).toEqual({});
    expect(openErasureOf({ ok: false, error: { jobId: "" } })).toEqual({});
    const withoutIds = openErasureOf({
      ok: false,
      error: { jobId: "j1", executionIds: "nope", total: "2" },
    });
    expect(withoutIds).toEqual({ jobId: "j1" });
    expect("executionIds" in withoutIds).toBe(false);
    expect(
      openErasureOf({ ok: false, error: { jobId: "j1", executionIds: ["e1", 2], total: 1 } }),
    ).toEqual({ jobId: "j1", total: 1 });
    expect(
      openErasureOf({ ok: false, error: { jobId: "j1", executionIds: ["e1", "e2"], total: 2 } }),
    ).toEqual({ jobId: "j1", executionIds: ["e1", "e2"], total: 2 });
  });
});

describe("answeredOf & failureOf", () => {
  it("formats status and safe code only", () => {
    expect(answeredOf(500, undefined)).toBe("the control plane answered 500");
    expect(answeredOf(500, { ok: false })).toBe("the control plane answered 500");
    expect(answeredOf(500, { ok: false, error: { code: "!abc" } })).toBe(
      "the control plane answered 500",
    );
    expect(answeredOf(500, { ok: false, error: { code: "abc!" } })).toBe(
      "the control plane answered 500",
    );
    expect(answeredOf(500, { ok: false, error: { code: "BAD CODE!" } })).toBe(
      "the control plane answered 500",
    );
    expect(answeredOf(500, { ok: false, error: asFixture<Envelope["error"]>({ code: 42 }) })).toBe(
      "the control plane answered 500",
    );
    expect(answeredOf(409, { ok: false, error: { code: "pause.closed" } })).toBe(
      "the control plane answered 409 (pause.closed)",
    );
  });

  it("maps control codes, 400, 401, and ownCodes with pauseIds", () => {
    const forbidden = failureOf(403, {
      ok: false,
      error: { code: "control.forbidden" },
    }) as CliError;
    expect([forbidden.kind, forbidden.code]).toEqual(["usage", "remote.forbidden"]);

    const limited = failureOf(429, {
      ok: false,
      error: { code: "control.rate-limited" },
    }) as CliError;
    expect([limited.kind, limited.code]).toEqual(["conflict", "remote.rate-limited"]);

    const badReq = failureOf(400, { ok: false, error: { code: "unknown.code" } }) as CliError;
    expect([badReq.kind, badReq.code]).toEqual(["usage", "remote.request-invalid"]);

    const unauth = failureOf(401, undefined) as CliError;
    expect([unauth.code, unauth.message, unauth.advice.hint]).toEqual([
      "remote.unauthenticated",
      "the control plane did not accept the token",
      "check AGBOSS_REMOTE_TOKEN: it may have expired or be for another instance",
    ]);

    const own = failureOf(
      409,
      { ok: false, error: { code: "erasure.blocked-by-open-pauses", pauseIds: ["p1", 2] } },
      { ownCodes: new Set(["erasure.blocked-by-open-pauses"]) },
    ) as ApplicationRefusal;
    expect(own).toBeInstanceOf(ApplicationRefusal);
    expect(own.pauseIds).toBeUndefined();
    expect(failureOf(409, undefined, { ownCodes: new Set(["x"]) })).toBeInstanceOf(CliError);
    const emptyOwn = failureOf(409, undefined, { ownCodes: new Set([""]) });
    expect(emptyOwn).toBeInstanceOf(ApplicationRefusal);
    expect(failureOf(409, { ok: false }, { ownCodes: new Set([""]) })).toBeInstanceOf(
      ApplicationRefusal,
    );
  });
});

describe("envelopeOf, bareRefusalOf, and kindLineOf", () => {
  it("parses valid envelopes and rejects malformed JSON or non-object values", () => {
    expect(envelopeOf("null")).toBeUndefined();
    expect(envelopeOf("{not json")).toBeUndefined();
    expect(envelopeOf('{"ok":true,"data":1}')).toEqual({ ok: true, data: 1 });

    expect(bareRefusalOf("null")).toBeUndefined();
    expect(bareRefusalOf("{not json")).toBeUndefined();
    expect(bareRefusalOf('{"code":123}')).toBeUndefined();
    expect(bareRefusalOf('{"code":"execution.erased"}')).toEqual({
      ok: false,
      error: { code: "execution.erased" },
    });

    expect(kindLineOf("null")).toBeUndefined();
    expect(kindLineOf("{not json")).toBeUndefined();
    expect(kindLineOf('{"kind":123}')).toBeUndefined();
    expect(kindLineOf('{"kind":"report","at":"2026-01-01T00:00:00Z"}')).toEqual({
      kind: "report",
      at: new Date("2026-01-01T00:00:00Z"),
    });
  });
});
