/**
 * #863 PR C: an entry of the replay cache is never trusted by its file. A poisoned payload, an entry copied from another
 * key (another branch, run, case, profile), a stale manifest, a future or expired entry, a file renamed to another entry's
 * name, a malformed or foreign-schema file, an unpinned dependency and a ttl of 0 are each a miss that says why — never a
 * hit, never an error.
 */
import { describe, expect, it } from "vitest";
import { canonicalDigest } from "../../../src/trust/canonical.js";
import {
  entryOf,
  lookupOf,
  REPLAY_ENTRY_SCHEMA,
  replayFileOf,
  type ReplayKeyParts,
} from "../../../src/eval/replay/entry.js";
import { manifestDigestOf, replayManifestOf } from "../../../src/eval/replay/manifest.js";

const digest = (char: string): string => char.repeat(64);
const manifest = replayManifestOf({ core: digest("a"), "code:desk-agent": digest("b") });

const keyOf = (over: Partial<ReplayKeyParts> = {}): ReplayKeyParts => ({
  kind: "run",
  suite: "desk-agent-eval-suite",
  caseName: "where-is-order-7",
  caseIdentity: digest("c"),
  judge: null,
  artifacts: null,
  node: null,
  stepInputDigest: null,
  runIndex: 1,
  variantIndex: null,
  visitNumber: 1,
  copyNumber: null,
  itemIndex: null,
  quorumGroup: null,
  profile: null,
  clockEpoch: null,
  chaos: null,
  manifest: manifestDigestOf(manifest),
  ...over,
});

const NOW = new Date("2026-12-05T12:00:00.000Z");
const HOUR = 3_600_000;
const payload = { value: "recorded" };
const payloadOf = (raw: unknown): { value: string } | undefined =>
  typeof raw === "object" && raw !== null && "value" in raw && typeof raw.value === "string"
    ? { value: raw.value }
    : undefined;

const recorded = (at = NOW) => {
  const key = keyOf();
  const entry = entryOf(key, manifest, payload, at);
  return { key, entry, file: replayFileOf(key) };
};

const lookup = (
  raw: unknown,
  file: string,
  want = { keyParts: keyOf(), manifest },
  limits = { now: NOW, ttlMs: HOUR },
) => lookupOf(raw, file, want, limits, payloadOf);

describe("lookupOf: a fresh entry of the same key and manifest is a hit", () => {
  it("returns the payload and when it was recorded", () => {
    const { entry, file } = recorded();

    expect(lookup(entry, file)).toEqual({ kind: "hit", payload, recordedAt: NOW.toISOString() });
  });

  it("reads an entry as the file holds it: after the round trip through JSON", () => {
    const { entry, file } = recorded();

    expect(lookup(JSON.parse(JSON.stringify(entry)) as unknown, file)).toMatchObject({
      kind: "hit",
    });
  });
});

describe("attacks: every one is a miss that says why", () => {
  it("a poisoned payload (edited in place, its digest left) is tampered", () => {
    const { entry, file } = recorded();

    expect(lookup({ ...entry, payload: { value: "poisoned" } }, file)).toEqual({
      kind: "miss",
      reason: "tampered",
    });
  });

  it("an entry copied from another run, case, suite, judge, profile, clock epoch or chaos is another key", () => {
    const { entry, file } = recorded();
    for (const other of [
      keyOf({ runIndex: 2 }),
      keyOf({ variantIndex: 0 }),
      keyOf({ caseName: "another-case" }),
      keyOf({ caseIdentity: digest("d") }),
      keyOf({ suite: "another-suite" }),
      keyOf({ profile: "staging" }),
      keyOf({ clockEpoch: "2026-01-01T00:00:00.000Z" }),
      keyOf({ chaos: digest("e") }),
      keyOf({ visitNumber: 2 }),
      keyOf({ copyNumber: 1 }),
      keyOf({ itemIndex: 3 }),
      keyOf({ quorumGroup: "g" }),
    ])
      expect(lookup(entry, file, { keyParts: other, manifest }), JSON.stringify(other)).toEqual({
        kind: "miss",
        reason: "wrong-key",
      });
  });

  it("an entry renamed to another entry's file is wrong-key, even when its own content is whole", () => {
    const { entry } = recorded();
    const otherFile = replayFileOf(keyOf({ runIndex: 2 }));

    expect(lookup(entry, otherFile, { keyParts: keyOf({ runIndex: 2 }), manifest })).toEqual({
      kind: "miss",
      reason: "wrong-key",
    });
  });

  it("an entry whose key parts were edited to the key asked for, its own file name left, is wrong-key", () => {
    const { entry } = recorded();
    const forged = { ...entry, keyParts: keyOf({ runIndex: 2 }) };
    const key = keyOf({ runIndex: 2 });

    expect(lookup(forged, replayFileOf(key), { keyParts: key, manifest })).toEqual({
      kind: "miss",
      reason: "wrong-key",
    });
  });

  it("an entry whose own kind was edited to another, key and file left, is wrong-key", () => {
    const { key, entry, file } = recorded();

    expect(lookup({ ...entry, kind: "judge" }, file, { keyParts: key, manifest })).toEqual({
      kind: "miss",
      reason: "wrong-key",
    });
  });

  it("a stale manifest: the key rests on the manifest, so the entry of the old one is under another file; put under the new one it is refused", () => {
    const { entry } = recorded();
    const now = replayManifestOf({ core: digest("a"), "code:desk-agent": digest("f") });
    const want = { keyParts: keyOf({ manifest: manifestDigestOf(now) }), manifest: now };

    // another manifest is another key and another file
    expect(replayFileOf(want.keyParts)).not.toBe(replayFileOf(keyOf()));
    // and an entry of the old manifest put under the new key's file is refused
    const found = lookup(entry, replayFileOf(want.keyParts), want);
    expect(found.kind).toBe("miss");
    expect(found).toMatchObject({ reason: "wrong-key" });
  });

  it("an entry whose manifest was edited to the manifest of now, its key digest left, is wrong-key", () => {
    const { entry, file } = recorded();
    const now = replayManifestOf({ core: digest("a"), "code:desk-agent": digest("f") });
    const forged = { ...entry, manifest: now };

    expect(lookup(forged, file)).toEqual({ kind: "miss", reason: "wrong-key" });
  });

  it("an entry recorded in the future is from-the-future; one older than the ttl is expired", () => {
    const future = recorded(new Date(NOW.getTime() + 1000));
    const old = recorded(new Date(NOW.getTime() - HOUR - 1));
    const edge = recorded(new Date(NOW.getTime() - HOUR));

    expect(lookup(future.entry, future.file)).toEqual({ kind: "miss", reason: "from-the-future" });
    expect(lookup(old.entry, old.file)).toEqual({ kind: "miss", reason: "expired" });
    expect(lookup(edge.entry, edge.file).kind).toBe("hit");
  });

  it("a ttl of 0 (or less, or not a number) is never a hit and never reads: disabled", () => {
    const { entry, file } = recorded();

    for (const ttlMs of [0, -1, Number.NaN])
      expect(lookup(entry, file, { keyParts: keyOf(), manifest }, { now: NOW, ttlMs })).toEqual({
        kind: "miss",
        reason: "disabled",
      });
  });

  it("a manifest of now with an unpinned dependency is never a hit, whatever the file holds", () => {
    const unpinned = replayManifestOf({ core: digest("a") }, { "rag:docs": "no identity" });

    expect(
      lookup(recorded().entry, recorded().file, {
        keyParts: keyOf({ manifest: manifestDigestOf(unpinned) }),
        manifest: unpinned,
      }),
    ).toMatchObject({ kind: "miss", reason: "unpinned" });
  });

  it("a caller whose key was made of another manifest asks for something never recorded", () => {
    const { entry, file } = recorded();

    expect(lookup(entry, file, { keyParts: keyOf({ manifest: digest("9") }), manifest })).toEqual({
      kind: "miss",
      reason: "wrong-key",
    });
  });

  it.each([
    ["absent", undefined, "absent"],
    ["not an object", "text", "malformed"],
    ["null", null, "malformed"],
    ["an array", [], "malformed"],
    ["an empty object", {}, "malformed"],
  ])("%s is %s", (_name, raw, reason) => {
    expect(lookup(raw, recorded().file)).toEqual({ kind: "miss", reason });
  });

  it("a digest that is not exactly 64 hex digits, anywhere in the entry, is no entry", () => {
    const { entry, file } = recorded();
    const bad = ["x" + digest("a"), digest("a") + "x", digest("a").slice(1), digest("A")];

    for (const value of bad) {
      expect(lookup({ ...entry, payloadDigest: value }, file), value).toEqual({
        kind: "miss",
        reason: "malformed",
      });
      expect(
        lookup({ ...entry, keyParts: { ...entry.keyParts, manifest: value } }, file),
        value,
      ).toEqual({ kind: "miss", reason: "malformed" });
    }
  });

  it("an entry with an extra field, a foreign schema or a malformed time is no entry", () => {
    const { entry, file } = recorded();

    expect(lookup({ ...entry, extra: 1 }, file)).toEqual({ kind: "miss", reason: "malformed" });
    expect(lookup({ ...entry, schema: REPLAY_ENTRY_SCHEMA + 1 }, file)).toEqual({
      kind: "miss",
      reason: "wrong-schema",
    });
    expect(lookup({ ...entry, recordedAt: "yesterday" }, file)).toEqual({
      kind: "miss",
      reason: "malformed",
    });
  });

  it("an entry whose manifest holds a name that is no part's name is a miss, never a throw", () => {
    const { entry, file } = recorded();
    const hostile = { ...entry, manifest: { ...entry.manifest, parts: { "C:\\x": digest("a") } } };

    expect(lookup(hostile, file)).toEqual({ kind: "miss", reason: "wrong-key" });
  });

  it("a payload that is not the kind of value the caller reads is bad-payload, even with a matching digest", () => {
    const key = keyOf();
    const odd = entryOf(key, manifest, { other: true }, NOW);

    expect(lookup(odd, replayFileOf(key))).toEqual({ kind: "miss", reason: "bad-payload" });
  });
});

describe("entryOf: what is recorded", () => {
  it("keeps an entry whatever the manifest, and one of an unpinned manifest or of another key is never found again", () => {
    const unpinned = replayManifestOf({ core: digest("a") }, { "rag:docs": "no identity" });
    const key = keyOf({ manifest: manifestDigestOf(unpinned) });
    const kept = entryOf(key, unpinned, payload, NOW);

    expect(kept.file).toBe(replayFileOf(key));
    expect(lookup(kept, kept.file, { keyParts: key, manifest: unpinned })).toMatchObject({
      reason: "unpinned",
    });
    const other = entryOf(keyOf({ manifest: digest("9") }), manifest, payload, NOW);
    expect(lookup(other, other.file)).toEqual({ kind: "miss", reason: "wrong-key" });
  });

  it("digests the payload as the file will read it: what JSON drops is no part of it", () => {
    const entry = entryOf(keyOf(), manifest, { value: "x", dropped: undefined }, NOW);

    expect(entry.payload).toEqual({ value: "x" });
    expect(entry.payloadDigest).toBe(canonicalDigest({ value: "x" }));
  });

  it("names its file by its key: the same key, the same file; any part of the key, another", () => {
    const base = replayFileOf(keyOf());

    expect(replayFileOf(keyOf())).toBe(base);
    expect(base).toMatch(/^replay-run-[0-9a-f]{32}\.json$/u);
    expect(replayFileOf(keyOf({ runIndex: 2 }))).not.toBe(base);
    expect(replayFileOf(keyOf({ kind: "judge" }))).toMatch(/^replay-judge-/u);
    const suffix = (file: string): string => file.slice(file.lastIndexOf("-") + 1);
    // the kind and the judge are in the digest, not only in the name's prefix
    expect(suffix(replayFileOf(keyOf({ kind: "judge" })))).not.toBe(suffix(base));
    expect(suffix(replayFileOf(keyOf({ judge: "grounded" })))).not.toBe(suffix(base));
    expect(suffix(replayFileOf(keyOf({ artifacts: digest("e") })))).not.toBe(suffix(base));
  });
});
