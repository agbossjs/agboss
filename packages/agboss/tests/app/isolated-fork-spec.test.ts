import { describe, expect, it } from "vitest";
import { FORK_ENV, forkSpecOf } from "../../src/app/remote/isolated-fork.js";

/** #1758: the spec the process of an isolated child reads from its environment. It holds paths of the parent's machine. */

const SPEC = {
  entry: "file:///srv/secret%20place/app.js",
  tenantId: "acme",
  executionId: "child-1",
  manifestPath: "/srv/secret place/agboss.manifest.json",
};

function errorOf(raw: string): string {
  try {
    forkSpecOf({ [FORK_ENV]: raw });
  } catch (error) {
    return String(error);
  }
  throw new Error("the spec was read");
}

describe("the spec of an isolated child's process", () => {
  it("carries the manifest its parent was checked with, that it was held to none, or nothing of it", () => {
    expect(forkSpecOf({ [FORK_ENV]: JSON.stringify(SPEC) })).toStrictEqual(SPEC);
    const { manifestPath: _, ...without } = SPEC;
    expect(forkSpecOf({ [FORK_ENV]: JSON.stringify(without) })).toStrictEqual(without);
    const none = { ...without, manifestPath: null };
    expect(forkSpecOf({ [FORK_ENV]: JSON.stringify(none) })).toStrictEqual(none);
    expect(forkSpecOf({})).toBeUndefined();
  });

  it.each([
    ["cut short", JSON.stringify(SPEC).slice(0, -1)],
    ["cut to a path", `${SPEC.manifestPath}"}`],
    ["without its child", JSON.stringify({ ...SPEC, executionId: undefined })],
    ["with a manifest that is no text", JSON.stringify({ ...SPEC, manifestPath: [SPEC.entry] })],
  ])("%s: is refused, and the error names no path", (_, raw) => {
    const said = errorOf(raw);
    expect(said).not.toContain("secret");
    expect(said).not.toContain("/srv");
  });
});
