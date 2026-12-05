/**
 * #863: the pointer to the last manifest recorded for a suite's runs or a judge's verdicts — the only thing that can say which
 * dependency changed, since a key rests on the manifest's digest. A file that is not one this code wrote is no pointer.
 */
import { describe, expect, it } from "vitest";
import { REPLAY_ENTRY_SCHEMA } from "../../../src/eval/replay/entry.js";
import { lastManifestOf, replayLastFileOf } from "../../../src/eval/replay/last.js";
import { replayManifestOf } from "../../../src/eval/replay/manifest.js";

const digest = (char: string): string => char.repeat(64);
const manifest = replayManifestOf({ core: digest("a") }, { "rag:docs": "no identity" });
const pointer = {
  schema: REPLAY_ENTRY_SCHEMA,
  kind: "run",
  manifest,
  recordedAt: "2026-12-05T12:00:00.000Z",
};

describe("lastManifestOf", () => {
  it("reads the manifest a pointer holds", () => {
    expect(lastManifestOf(pointer, "run")).toEqual(manifest);
  });

  it("reads the pointer of a workflow step, and a step's is another kind", () => {
    const step = { ...pointer, kind: "step" };

    expect(lastManifestOf(step, "step")).toEqual(manifest);
    expect(lastManifestOf(step, "run")).toBeUndefined();
    expect(lastManifestOf(pointer, "step")).toBeUndefined();
  });

  it("is none for a pointer of another kind, another schema, an extra field, a non-manifest or a hostile part name", () => {
    expect(lastManifestOf(pointer, "judge")).toBeUndefined();
    expect(lastManifestOf({ ...pointer, schema: REPLAY_ENTRY_SCHEMA + 1 }, "run")).toBeUndefined();
    expect(lastManifestOf({ ...pointer, extra: 1 }, "run")).toBeUndefined();
    expect(lastManifestOf("text", "run")).toBeUndefined();
    expect(lastManifestOf(undefined, "run")).toBeUndefined();
    expect(
      lastManifestOf(
        { ...pointer, manifest: { ...manifest, parts: { "C:\\x": digest("a") } } },
        "run",
      ),
    ).toBeUndefined();
  });
});

describe("replayLastFileOf", () => {
  it("is one file for one kind, suite and judge, and another for any other", () => {
    const base = replayLastFileOf("run", "suite", null);

    expect(base).toMatch(/^replay-last-run-[0-9a-f]{32}\.json$/u);
    expect(replayLastFileOf("run", "suite", null)).toBe(base);
    expect(replayLastFileOf("run", "other", null)).not.toBe(base);
    expect(replayLastFileOf("judge", "suite", null)).not.toBe(base);
    expect(replayLastFileOf("step", "suite", null)).not.toBe(base);
    expect(replayLastFileOf("step", "suite", null)).toMatch(
      /^replay-last-step-[0-9a-f]{32}\.json$/u,
    );
    expect(replayLastFileOf("judge", "suite", "j")).not.toBe(
      replayLastFileOf("judge", "suite", null),
    );
  });
});
