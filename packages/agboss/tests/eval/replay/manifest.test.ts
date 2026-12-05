/**
 * #863 PR B: the dependency manifest of a replay — canonical, OS-portable, and honest about what it cannot pin. The
 * same parts in any order are the same bytes; a part's name is never a path; a dependency that cannot be established is
 * `unpinned` and the manifest is never replayable; the reasons a recorded manifest differs name the part that changed.
 */
import { describe, expect, it } from "vitest";
import {
  invalidationText,
  invalidationsOf,
  isReplayable,
  manifestDigestOf,
  portablePartName,
  replayManifestOf,
} from "../../../src/eval/replay/manifest.js";

const digest = (char: string): string => char.repeat(64);

describe("replayManifestOf", () => {
  it("is the same manifest, with the same digest, whatever order the parts were given in", () => {
    const one = replayManifestOf({ "code:desk-agent": digest("a"), core: digest("b") });
    const other = replayManifestOf({ core: digest("b"), "code:desk-agent": digest("a") });

    expect(manifestDigestOf(one)).toBe(manifestDigestOf(other));
    expect(Object.keys(one.parts)).toEqual(["code:desk-agent", "core"]);
  });

  it("a part's digest that is not a sha-256 fails closed: a part left empty never hides a dependency", () => {
    expect(() => replayManifestOf({ lockfile: "" })).toThrow(/digest is not a sha-256/u);
    expect(() => replayManifestOf({ lockfile: "ABC" })).toThrow(/digest is not a sha-256/u);
    expect(() => replayManifestOf({ lockfile: digest("A") })).toThrow(/digest is not a sha-256/u);
  });

  it("changes its digest with any part, with a part's name and with what is unpinned", () => {
    const base = replayManifestOf({ core: digest("a") });

    expect(manifestDigestOf(replayManifestOf({ core: digest("b") }))).not.toBe(
      manifestDigestOf(base),
    );
    expect(manifestDigestOf(replayManifestOf({ lockfile: digest("a") }))).not.toBe(
      manifestDigestOf(base),
    );
    expect(
      manifestDigestOf(replayManifestOf({ core: digest("a") }, { "rag:docs": "no identity" })),
    ).not.toBe(manifestDigestOf(base));
  });

  it("a manifest with an unpinned dependency is never replayable", () => {
    expect(isReplayable(replayManifestOf({ core: digest("a") }))).toBe(true);
    expect(
      isReplayable(replayManifestOf({ core: digest("a") }, { "rag:docs": "no identity" })),
    ).toBe(false);
  });
});

describe("portablePartName: the same names on every OS", () => {
  it.each([
    "code:desk-agent",
    "tool:issue-refund-tool",
    "model:refunds-workflow/agent:desk-agent",
    "endpoint:refunds-workflow/agent:desk-agent:0",
    "file:tool-cassette",
    "mode:tool-eval",
  ])("%s is portable", (name) => {
    expect(portablePartName(name)).toBe(name);
  });

  it.each([
    "C:\\work\\src\\agent.ts",
    "src\\agent.ts",
    "/etc/passwd",
    "../secret",
    "a//b",
    "D:agent",
    "",
    " leading",
  ])("%j is refused: no path or separator of an OS enters a manifest", (name) => {
    expect(() => portablePartName(name)).toThrow(/not portable/u);
  });

  it("a manifest refuses a non-portable name for a part and for an unpinned one", () => {
    expect(() => replayManifestOf({ "C:\\x": digest("a") })).toThrow(/not portable/u);
    expect(() => replayManifestOf({}, { "..\\x": "why" })).toThrow(/not portable/u);
  });
});

describe("invalidationsOf: why a recorded manifest is not the manifest of now", () => {
  const recorded = replayManifestOf({
    core: digest("1"),
    "prompt:refunds-workflow/agent:desk-agent": digest("2"),
    "tool:issue-refund-tool": digest("3"),
    "model:refunds-workflow/agent:desk-agent": digest("4"),
  });

  it("names nothing when they agree", () => {
    expect(invalidationsOf(recorded, recorded)).toEqual([]);
  });

  it("an unchanged prompt and a changed tool implementation: the tool, by name, and nothing else", () => {
    const now = replayManifestOf({ ...recorded.parts, "tool:issue-refund-tool": digest("9") });

    const found = invalidationsOf(recorded, now);

    expect(found).toEqual([
      {
        part: "tool:issue-refund-tool",
        change: "changed",
        message: "tool implementation changed: issue-refund-tool",
      },
    ]);
    expect(invalidationText(found)).toBe("tool implementation changed: issue-refund-tool");
  });

  it("changed model settings, an added dependency and a removed one are each named, in code-unit order", () => {
    const { core: _core, ...withoutCore } = recorded.parts;
    const now = replayManifestOf({
      ...withoutCore,
      "model:refunds-workflow/agent:desk-agent": digest("8"),
      "rag:docs": digest("7"),
    });

    expect(invalidationsOf(recorded, now).map((one) => [one.change, one.message])).toEqual([
      ["removed", "@agboss/core version removed: core"],
      ["changed", "model settings changed: refunds-workflow/agent:desk-agent"],
      ["added", "knowledge-base data added: docs"],
    ]);
  });

  it("an unpinned dependency of now is a reason of its own, whatever was recorded", () => {
    const now = replayManifestOf(recorded.parts, {
      "rag:docs": "has neither version nor fingerprint()",
    });

    expect(invalidationsOf(recorded, now)).toEqual([
      {
        part: "rag:docs",
        change: "unpinned",
        message:
          "rag:docs cannot be pinned (has neither version nor fingerprint()): never replayed",
      },
    ]);
    expect(invalidationsOf(undefined, now)).toHaveLength(1);
  });
});
