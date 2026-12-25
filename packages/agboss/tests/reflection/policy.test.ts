/** #1664: `Reflection.periodic` / `Reflection.disabled`, the settings they resolve to and the values that are refused (Q4). */
import { describe, expect, it } from "vitest";
import { PlainTextDto } from "../../src/dto/index.js";
import { Judge, JudgeVerdict } from "../../src/index.js";
import {
  Reflection,
  reflectionPolicyViolations,
  reflectionSettingsOf,
  type ReflectionPolicyConfig,
} from "../../src/reflection/policy.js";
import { days, hours, ms, Ttl } from "../../src/units/index.js";

const codesOf = (policy: unknown) =>
  reflectionPolicyViolations("desk", policy as ReflectionPolicyConfig).map(({ code }) => code);

describe("the reflection policy (#1664)", () => {
  it("keeps hourly rollups 30 days and 25 samples a ring for 14 days, unless told otherwise", () => {
    const defaults = {
      bucketWidthMs: 3_600_000,
      rollupTtlMs: 30 * 86_400_000,
      anomalyTtlMs: 14 * 86_400_000,
      anomalyReservoirPerBucket: 25,
      stalledPauseAfterMs: 86_400_000,
      repeatAfterMs: 600_000,
      scoring: { judges: [], leaseMs: 600_000 },
    };

    expect(reflectionSettingsOf(undefined)).toEqual(defaults);
    expect(reflectionSettingsOf(Reflection.periodic())).toEqual(defaults);
    expect(Reflection.periodic()).toMatchObject({ enabled: true });
  });

  it("takes each setting on its own", () => {
    expect(
      reflectionSettingsOf(
        Reflection.periodic({
          rollupTtl: days(7),
          bucketWindow: "1d",
          anomalyReservoirPerBucket: 0,
          anomalyTtl: hours(2),
          stalledPauseAfter: hours(3),
          repeatAfter: ms(0),
          scoreLease: hours(1),
        }),
      ),
    ).toEqual({
      bucketWidthMs: 86_400_000,
      rollupTtlMs: 7 * 86_400_000,
      anomalyTtlMs: 7_200_000,
      anomalyReservoirPerBucket: 0,
      stalledPauseAfterMs: 10_800_000,
      repeatAfterMs: 0,
      scoring: { judges: [], leaseMs: 3_600_000 },
    });
  });

  it("records nothing when disabled, and rollupTtl: Ttl.None is disabled (Q4)", () => {
    expect(Reflection.disabled().enabled).toBe(false);
    expect(reflectionSettingsOf(Reflection.disabled())).toBeUndefined();
    expect(reflectionSettingsOf(Reflection.periodic({ rollupTtl: Ttl.None }))).toBeUndefined();
    expect(codesOf(Reflection.periodic({ rollupTtl: Ttl.None }))).toEqual([]);
    expect(codesOf(Reflection.disabled())).toEqual([]);
  });

  it.each([
    Ttl.Forever,
    ms(0),
    Number.NaN,
    Number.POSITIVE_INFINITY,
    days(3651),
    Number.MAX_SAFE_INTEGER,
    "soon",
    -1,
  ])("refuses rollupTtl and anomalyTtl %s", (ttl) => {
    expect(codesOf({ enabled: true, rollupTtl: ttl })).toEqual(["reflection.unbounded-ttl"]);
    expect(codesOf({ enabled: true, anomalyTtl: ttl })).toEqual(["reflection.unbounded-ttl"]);
  });

  it("accepts a TTL of ten years", () => {
    const longest = days(3650);

    expect(codesOf(Reflection.periodic({ rollupTtl: longest, anomalyTtl: longest }))).toEqual([]);
  });

  it("refuses anomalyTtl: Ttl.None, naming the setting that keeps no sample", () => {
    const [found, ...rest] = reflectionPolicyViolations("desk", {
      ...Reflection.periodic(),
      anomalyTtl: Ttl.None,
    } as never);

    expect(rest).toEqual([]);
    expect(found).toMatchObject({ code: "reflection.unbounded-ttl", nodes: ["desk"] });
    expect(found?.message).toContain("anomalyReservoirPerBucket: 0");
  });

  it.each([-1, 201, 2.5, Number.NaN, "25"])("refuses a reservoir of %s", (size) => {
    expect(codesOf({ enabled: true, anomalyReservoirPerBucket: size })).toEqual([
      "reflection.invalid-reservoir",
    ]);
  });

  it.each([0, 1, 200])("accepts a reservoir of %s", (size) => {
    expect(codesOf(Reflection.periodic({ anomalyReservoirPerBucket: size }))).toEqual([]);
  });

  it("refuses a bucket window that is neither an hour nor a day", () => {
    expect(codesOf({ enabled: true, bucketWindow: "2h" })).toEqual(["reflection.invalid-window"]);
    expect(codesOf({ enabled: true, bucketWindow: "constructor" })).toEqual([
      "reflection.invalid-window",
    ]);
    expect(codesOf(Reflection.periodic({ bucketWindow: "1d" }))).toEqual([]);
  });

  it.each([ms(0), -1, Ttl.None, Ttl.Forever, Number.NaN, days(3651), "a day"])(
    "refuses a stalled pause's threshold of %s",
    (after) => {
      expect(codesOf({ enabled: true, stalledPauseAfter: after })).toEqual([
        "reflection.invalid-duration",
      ]);
    },
  );

  it("takes a repeat window from none to a day, and refuses any other", () => {
    for (const repeatAfter of [ms(0), hours(24)])
      expect(codesOf(Reflection.periodic({ repeatAfter }))).toEqual([]);
    for (const repeatAfter of [-1, hours(24) + 1, Number.NaN, Ttl.None, "10m"])
      expect(codesOf({ enabled: true, repeatAfter })).toEqual(["reflection.invalid-duration"]);
  });

  it("reports every broken setting at once, and none of an application that sets nothing", () => {
    expect(
      codesOf({ enabled: true, rollupTtl: Ttl.Forever, anomalyReservoirPerBucket: 500 }),
    ).toEqual(["reflection.unbounded-ttl", "reflection.invalid-reservoir"]);
    expect(codesOf(undefined)).toEqual([]);
  });
});

describe("#1664: the judges and the lease of a policy", () => {
  @Judge({ name: "policy-judge", output: PlainTextDto })
  class PolicyJudge {
    judge(): JudgeVerdict {
      return JudgeVerdict.passed();
    }
  }
  class SomeWorkflow {
    readonly isListed = true;
  }
  const codes = (judges: readonly object[]) =>
    reflectionPolicyViolations("desk", { enabled: true, judges } as never, [SomeWorkflow]).map(
      ({ code }) => code,
    );
  const right = { workflow: SomeWorkflow, judge: PolicyJudge };

  it("refuses a class that is no judge, a workflow of another application, and one judge twice", () => {
    expect(codes([right])).toEqual([]);
    for (const wrong of [
      [{ ...right, judge: SomeWorkflow }],
      [{ ...right, judge: undefined }],
      [{ ...right, workflow: PolicyJudge }],
      [right, right],
    ])
      expect(codes(wrong)).toEqual(["reflection.invalid-judge"]);
  });

  it("takes a lease above none and up to a day", () => {
    expect(codesOf(Reflection.periodic({ maxCertificateAge: days(90) }))).toEqual([]);
    for (const maxCertificateAge of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "90d"])
      expect(codesOf({ enabled: true, maxCertificateAge })).toEqual([
        "reflection.invalid-duration",
      ]);
    expect(codesOf(Reflection.periodic({ scoreLease: hours(24) }))).toEqual([]);
    for (const scoreLease of [0, -1, hours(24) + 1, Number.NaN, "10m"])
      expect(codesOf({ enabled: true, scoreLease })).toEqual(["reflection.invalid-duration"]);
  });
});
