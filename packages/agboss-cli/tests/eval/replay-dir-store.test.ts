/**
 * #871: a cache folder named with `--from-cache` is read and never written; a link in the folder's place or in a file's, an
 * oversize file and a name that is no entry's are never opened.
 */
import { mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cacheBodyOf, replayEntryOf, replayManifestOf, sha256Hex } from "@agboss/core/internal";
import { describe, expect, it } from "vitest";
import { CliError } from "../../src/cli/errors.js";
import { replayDirStoreOf } from "../../src/eval/replay-dir-store.js";
import { MAX_ENTRY_BYTES } from "../../src/eval/replay-store.js";

const HEX = "0123456789abcdef".repeat(2);
const NAME = `replay-judge-${HEX}.json`;
const dirOf = (): string => mkdtempSync(join(tmpdir(), "agboss-dir-store-"));

const refusal = (run: () => unknown): CliError => {
  try {
    run();
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("not refused");
};

describe("replayDirStoreOf", () => {
  it("reads an entry's file by its exact name, and never writes", () => {
    const dir = dirOf();
    writeFileSync(join(dir, NAME), '{"a":1}');
    const store = replayDirStoreOf(dir);
    const entry = replayEntryOf(
      {
        kind: "judge",
        suite: "s",
        caseName: "c",
        caseIdentity: "c".repeat(64),
        judge: "j",
        artifacts: "a".repeat(64),
        node: null,
        stepInputDigest: null,
        runIndex: 1,
        variantIndex: null,
        visitNumber: null,
        copyNumber: null,
        itemIndex: null,
        quorumGroup: null,
        profile: null,
        clockEpoch: null,
        chaos: null,
        manifest: "b".repeat(64),
      },
      replayManifestOf({ core: "b".repeat(64) }),
      { v: 1 },
      new Date(),
    );

    expect(store.read(NAME)).toEqual({ a: 1 });
    store.write(`replay-judge-${"f".repeat(32)}.json`, entry);
    expect(readdirSync(dir)).toEqual([NAME]);
  });

  it("opens no name that is not an entry's, no link, no folder, no oversize or non-JSON file", () => {
    const dir = dirOf();
    const elsewhere = dirOf();
    writeFileSync(join(elsewhere, "real.json"), '{"a":1}');
    symlinkSync(join(elsewhere, "real.json"), join(dir, NAME));
    mkdirSync(join(dir, `replay-run-${HEX}.json`));
    writeFileSync(join(dir, `replay-step-${HEX}.json`), "x".repeat(MAX_ENTRY_BYTES + 1));
    writeFileSync(join(dir, `replay-last-run-${HEX}.json`), "not json");
    writeFileSync(join(dir, "notes.json"), '{"a":1}');
    const store = replayDirStoreOf(dir);

    for (const name of [
      NAME,
      `replay-run-${HEX}.json`,
      `replay-step-${HEX}.json`,
      `replay-last-run-${HEX}.json`,
      "notes.json",
      "../x.json",
      `replay-run-${HEX}.json.tmp`,
      "cache-attestation.json",
    ])
      expect(store.read(name), name).toBeUndefined();
  });

  it("refuses a folder that is not there, a link in its place and a file", () => {
    const dir = dirOf();
    const real = dirOf();
    symlinkSync(real, join(dir, "link"));
    writeFileSync(join(dir, "file"), "x");

    expect(refusal(() => replayDirStoreOf(join(dir, "none")))).toMatchObject({
      kind: "usage",
      code: "eval.rescore-cache-missing",
    });
    for (const bad of ["link", "file"])
      expect(refusal(() => replayDirStoreOf(join(dir, bad)))).toMatchObject({
        kind: "usage",
        code: "eval.rescore-cache-link",
      });
  });

  it("through an attestation: an entry it does not list, or one changed since, is no entry", () => {
    const dir = dirOf();
    writeFileSync(join(dir, NAME), '{"a":1}');
    const other = `replay-judge-${"e".repeat(32)}.json`;
    writeFileSync(join(dir, other), '{"b":2}');
    const body = cacheBodyOf({ [NAME]: sha256Hex('{"a":1}') }, "2026-12-05T00:00:00.000Z", "abc");
    const attested = {
      ...body,
      attestation: { signer: "s", registryGenesisHash: "g", registrySequence: 1, signature: "x" },
    };
    const store = replayDirStoreOf(dir, attested);

    expect(store.read(NAME)).toEqual({ a: 1 });
    expect(store.read(other)).toBeUndefined();
    writeFileSync(join(dir, NAME), '{"a":9}');
    expect(store.read(NAME)).toBeUndefined();
  });
});
