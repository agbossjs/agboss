/**
 * #1465 part 2 — `@Application({ deployment })`: the liveness row's interval and time to live and the scale-to-zero
 * flags, each over plain values (the defaults filled in, only `true` turns a flag on), the rules a timer obeys
 * (`[limits.timeout-invalid]`: a positive duration up to 24 hours, the TTL not below the interval), and an instance that
 * beats and judges liveness by what the application says.
 */
import { describe, expect, it } from "vitest";
import { asFixture } from "../helpers/as-fixture.js";
import {
  DEFAULT_HEARTBEAT_INTERVAL,
  DEFAULT_LIVENESS_TTL,
  deploymentOf,
  deploymentViolations,
  type ApplicationDeploymentOptions,
} from "../../src/application/deployment.js";
import type { ApplicationOptions } from "../../src/application/application.js";
import { APPLICATION_KEYS } from "../../src/components/option-lists/application.js";
import { hours, minutes, seconds, type Milliseconds } from "../../src/units/index.js";

/** A number a JavaScript caller may give for a duration, whatever it is. */
const raw = (value: number): Milliseconds => value as Milliseconds;

const violationsOf = (deployment: ApplicationDeploymentOptions | undefined): string[] =>
  deploymentViolations({ name: "shop-application", deployment } as ApplicationOptions).map(
    (found) => `${found.code} ${found.message}`,
  );

describe("the deployment an application runs with", () => {
  it("is thirty seconds, five intervals, no scale to zero, when nothing is given", () => {
    expect(deploymentOf(undefined)).toEqual({
      heartbeatInterval: seconds(30),
      livenessTtl: seconds(150),
      scaleToZero: false,
      allowScaledToZeroOlderBuilds: false,
    });
    expect(DEFAULT_HEARTBEAT_INTERVAL).toBe(seconds(30));
    expect(DEFAULT_LIVENESS_TTL).toBe(seconds(150));
    expect(deploymentOf({})).toEqual(deploymentOf(undefined));
  });

  it("is each one given", () => {
    expect(
      deploymentOf({
        heartbeatInterval: seconds(10),
        livenessTtl: seconds(60),
        scaleToZero: true,
        allowScaledToZeroOlderBuilds: true,
      }),
    ).toEqual({
      heartbeatInterval: seconds(10),
      livenessTtl: seconds(60),
      scaleToZero: true,
      allowScaledToZeroOlderBuilds: true,
    });
  });

  it("turns a flag on only for true: a JavaScript caller's 'yes' or 1 is no scale to zero", () => {
    const loose = asFixture<ApplicationDeploymentOptions>({
      scaleToZero: "yes",
      allowScaledToZeroOlderBuilds: 1,
    });

    expect(deploymentOf(loose)).toMatchObject({
      scaleToZero: false,
      allowScaledToZeroOlderBuilds: false,
    });
  });

  it("is a key of the application's options, with its four fields", () => {
    expect(APPLICATION_KEYS.keys.has("deployment")).toBe(true);
    expect([...(APPLICATION_KEYS.nested.get("deployment")?.keys ?? [])].sort()).toEqual([
      "allowScaledToZeroOlderBuilds",
      "heartbeatInterval",
      "livenessTtl",
      "scaleToZero",
    ]);
  });
});

describe("the rules of a deployment's timers", () => {
  it("accepts none, the defaults, and a TTL equal to the interval", () => {
    expect(violationsOf(undefined)).toEqual([]);
    expect(violationsOf({})).toEqual([]);
    expect(violationsOf({ heartbeatInterval: seconds(30), livenessTtl: seconds(150) })).toEqual([]);
    expect(violationsOf({ heartbeatInterval: seconds(30), livenessTtl: seconds(30) })).toEqual([]);
    expect(violationsOf({ heartbeatInterval: hours(24), livenessTtl: hours(24) })).toEqual([]);
  });

  it("refuses an interval or a TTL that is not a positive duration", () => {
    expect(violationsOf({ heartbeatInterval: raw(0) })).toEqual([
      "limits.timeout-invalid its deployment.heartbeatInterval is 0, not a positive duration",
    ]);
    expect(violationsOf({ livenessTtl: raw(-5) })).toEqual([
      "limits.timeout-invalid its deployment.livenessTtl is -5, not a positive duration",
    ]);
    expect(violationsOf({ heartbeatInterval: raw(Number.NaN) })).toHaveLength(1);
    expect(violationsOf({ livenessTtl: raw(Number.POSITIVE_INFINITY) })).toHaveLength(1);
  });

  it("refuses a timer above 24 hours: a longer one would fire at once", () => {
    const found = violationsOf({
      heartbeatInterval: raw(hours(24) + 1),
      livenessTtl: raw(hours(48)),
    });

    expect(found).toHaveLength(2);
    expect(found.every((one) => one.startsWith("limits.timeout-invalid its deployment."))).toBe(
      true,
    );
  });

  it("refuses a TTL below the interval: every row would read as dead before its next beat", () => {
    expect(violationsOf({ heartbeatInterval: seconds(30), livenessTtl: seconds(29) })).toEqual([
      "limits.timeout-invalid its deployment.livenessTtl is 29000 ms, below deployment.heartbeatInterval (30000 ms): every row would read as dead before its next beat",
    ]);
  });

  it("holds the default interval against a TTL given alone, and the default TTL against an interval given alone", () => {
    expect(violationsOf({ livenessTtl: seconds(10) })).toHaveLength(1);
    expect(violationsOf({ heartbeatInterval: minutes(10) })).toHaveLength(1);
    expect(violationsOf({ heartbeatInterval: seconds(150) })).toEqual([]);
  });

  it("names the application", () => {
    const [found] = deploymentViolations({
      name: "shop-application",
      deployment: { heartbeatInterval: raw(0) },
    } as ApplicationOptions);

    expect(found?.nodes).toEqual(["shop-application"]);
  });
});
