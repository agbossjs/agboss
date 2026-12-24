/**
 * #1619: the framework reads a few keys by variable name from the process's environment (the storage's, the PII
 * policies', the anonymisation's, the idempotency's). A variable a cloud store holds reaches them as the value it
 * had at the start — never as the process's own value or nothing.
 */
import { describe, expect, it } from "vitest";
import { processEnvWith, overridesOf } from "../../src/environments/overrides.js";
import { defineEnv } from "../../src/environments/define-env.js";
import { liveSecret, secret } from "../../src/environments/secret.js";

const appEnv = defineEnv({ key: secret("SNAP_KEY"), other: secret.optional("SNAP_OTHER") });

describe("#1619: bound secrets in the carried environment", () => {
  it("puts the live secret's value under its variable, and leaves the process's own value out of the way", () => {
    let value = "from-store";
    const carried = processEnvWith(
      { SNAP_KEY: "from-process", UNRELATED: "u" },
      [],
      new Map([[appEnv.key, liveSecret("key", () => value)]]),
    );
    value = "rotated";

    expect(carried.SNAP_KEY).toBe("from-store");
    expect(carried.UNRELATED).toBe("u");
    expect(overridesOf(carried)?.has(appEnv.key)).toBe(true);
  });

  it("names an optional secret's variable too, and does not touch the environment it was given", () => {
    const base: NodeJS.ProcessEnv = { SNAP_OTHER: "process" };
    const carried = processEnvWith(
      base,
      [],
      new Map([[appEnv.other, liveSecret("other", () => "x")]]),
    );

    expect(carried.SNAP_OTHER).toBe("x");
    expect(base.SNAP_OTHER).toBe("process");
  });

  it("an extra that is no secret is carried by reference only", () => {
    const carried = processEnvWith({}, [], new Map([[appEnv.key, "not-a-secret"]]));
    expect(carried.SNAP_KEY).toBeUndefined();
  });
});
