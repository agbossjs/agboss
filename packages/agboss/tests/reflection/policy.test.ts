/** #1664: `Reflection.periodic` / `Reflection.disabled`, the settings they resolve to and the values that are refused (Q4). */
import { describe, expect, it } from "vitest";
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
        }),
      ),
    ).toEqual({
      bucketWidthMs: 86_400_000,
      rollupTtlMs: 7 * 86_400_000,
      anomalyTtlMs: 7_200_000,
      anomalyReservoirPerBucket: 0,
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

  it("reports every broken setting at once, and none of an application that sets nothing", () => {
    expect(
      codesOf({ enabled: true, rollupTtl: Ttl.Forever, anomalyReservoirPerBucket: 500 }),
    ).toEqual(["reflection.unbounded-ttl", "reflection.invalid-reservoir"]);
    expect(codesOf(undefined)).toEqual([]);
  });
});
