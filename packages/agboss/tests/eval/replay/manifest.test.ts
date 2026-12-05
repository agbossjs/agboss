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

describe("what the manifest refuses names the part", () => {
  it("a name or a digest refused is named by its part, with the reason", () => {
    const thrown = (run: () => unknown): { path: string; reason: string } => {
      try {
        run();
      } catch (error) {
        return error as { path: string; reason: string };
      }
      throw new Error("not refused");
    };

    expect(thrown(() => replayManifestOf({ "C:\\x": digest("a") }))).toMatchObject({
      path: "replay:C:\\x",
      reason: "a manifest part's name is not portable",
    });
    expect(thrown(() => replayManifestOf({ core: "x" }))).toMatchObject({
      path: "replay:core",
      reason: "a manifest part's digest is not a sha-256",
    });
  });

  it("a digest is exactly 64 lowercase hex digits: nothing before, nothing after", () => {
    for (const bad of ["x" + digest("a"), digest("a") + "x", digest("a").slice(1)])
      expect(() => replayManifestOf({ core: bad }), bad).toThrow(/not a sha-256/u);
  });

  it("the parts are in code-unit order whatever order they came in", () => {
    const names = ["b", "a", "cc:1", "cc", "B", "aa:z"];
    const forward = replayManifestOf(Object.fromEntries(names.map((name) => [name, digest("a")])));
    const backward = replayManifestOf(
      Object.fromEntries([...names].reverse().map((name) => [name, digest("a")])),
    );
    const unpinned = replayManifestOf({}, Object.fromEntries(names.map((name) => [name, "why"])));

    expect(Object.keys(forward.parts)).toEqual(["B", "a", "aa:z", "b", "cc", "cc:1"]);
    expect(Object.keys(backward.parts)).toEqual(Object.keys(forward.parts));
    expect(Object.keys(unpinned.unpinned)).toEqual(["B", "a", "aa:z", "b", "cc", "cc:1"]);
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

  it("every kind of part has its label, and one with no kind or an unknown one is a dependency", () => {
    const labels: Record<string, string> = {
      code: "code",
      tool: "tool implementation",
      guardrail: "guardrail",
      policy: "PII or guardrail policy",
      prompt: "prompt",
      model: "model settings",
      endpoint: "transport endpoint",
      core: "@agboss/core version",
      lockfile: "dependency lockfile",
      tsconfig: "tsconfig",
      rag: "knowledge-base data",
      mode: "tool eval mode",
      file: "file content",
      judge: "judge",
      input: "input",
    };
    const none = replayManifestOf({});

    for (const [kind, label] of Object.entries(labels))
      expect(
        invalidationsOf(none, replayManifestOf({ [`${kind}:x`]: digest("a") }))[0]?.message,
      ).toBe(`${label} added: x`);
    expect(invalidationsOf(none, replayManifestOf({ "other:x": digest("a") }))[0]?.message).toBe(
      "dependency added: x",
    );
    expect(invalidationsOf(none, replayManifestOf({ plain: digest("a") }))[0]?.message).toBe(
      "dependency added: plain",
    );
    expect(invalidationsOf(none, replayManifestOf({ core: digest("a") }))[0]?.message).toBe(
      "@agboss/core version added: core",
    );
  });

  it("the reasons are in code-unit order of the parts, and the text joins them with a semicolon", () => {
    const before = replayManifestOf({ "tool:b": digest("1"), "tool:a": digest("1") });
    const now = replayManifestOf({ "tool:b": digest("2"), "tool:a": digest("2") });
    const found = invalidationsOf(before, now);

    expect(found.map((one) => one.part)).toEqual(["tool:a", "tool:b"]);
    expect(invalidationText(found)).toBe(
      "tool implementation changed: a; tool implementation changed: b",
    );
    expect(invalidationText([])).toBe("");
  });

  it("a part only now has, sorting before one only the record has, is listed first", () => {
    const found = invalidationsOf(
      replayManifestOf({ "tool:zz": digest("1") }),
      replayManifestOf({ "tool:aa": digest("1") }),
    );

    expect(found.map((one) => [one.part, one.change])).toEqual([
      ["tool:aa", "added"],
      ["tool:zz", "removed"],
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
