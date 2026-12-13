/**
 * #1565: `testSecret(value)` — a resolved `Secret` a unit test hands a component by hand: `reveal()` gives the value, and
 * everything else (`String`, JSON, `inspect`) still prints the mask.
 */
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import {
  Secret,
  SECRET_MASK,
  isResolvedSecret,
  variableOfSecret,
} from "../../src/environments/secret.js";
import { testSecret } from "../../src/testing/index.js";

describe("#1565: testSecret", () => {
  it("is a resolved Secret that reveals its value and prints the mask", () => {
    const secret = testSecret("ghp_value");

    expect(secret).toBeInstanceOf(Secret);
    expect(isResolvedSecret(secret)).toBe(true);
    expect(secret.reveal()).toBe("ghp_value");
    expect(String(secret)).toBe(SECRET_MASK);
    expect(JSON.stringify({ secret })).not.toContain("ghp_value");
    expect(inspect(secret)).not.toContain("ghp_value");
  });

  it("names the variable it stands for: TEST_SECRET unless told", () => {
    expect(variableOfSecret(testSecret("x"))).toBe("TEST_SECRET");
    expect(variableOfSecret(testSecret("x", "GITHUB_TOKEN"))).toBe("GITHUB_TOKEN");
  });
});
