/**
 * #871, #863 part C: which store a rescore reads verdicts from. A pull request keeps the attested store of its session —
 * a forged entry in its own cache replays nothing — and may not name another folder; a folder that is not the project's is
 * read only for a person's own run, through the attestation when there is one.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JudgeGateTrigger, cacheBodyOf, sha256Hex, type ReplayStore } from "@agboss/core/internal";
import { describe, expect, it } from "vitest";
import { CliError } from "../../src/cli/errors.js";
import { replayStoreOf } from "../../src/eval/replay-store.js";
import { rescoreStoreOf } from "../../src/eval/replay-dir-store.js";

const NAME = `replay-judge-${"0123456789abcdef".repeat(2)}.json`;
const attestation = { signer: "s", registryGenesisHash: "g", registrySequence: 1, signature: "x" };

const projectOf = (): { root: string; own: string } => {
  const root = mkdtempSync(join(tmpdir(), "agboss-rescore-store-"));
  const own = join(root, ".agboss", "eval-cache");
  mkdirSync(own, { recursive: true });
  return { root, own };
};

describe("rescoreStoreOf", () => {
  it("a pull request's own cache keeps the attested store: a forged entry replays nothing", () => {
    const { root, own } = projectOf();
    writeFileSync(join(own, NAME), '{"forged":true}');
    const attested = {
      ...cacheBodyOf({ [NAME]: sha256Hex('{"signed":true}') }, "2026-12-05T00:00:00.000Z", "abc"),
      attestation,
    };
    const sessionStore = replayStoreOf(root, attested, true);

    const store = rescoreStoreOf({
      trigger: JudgeGateTrigger.PullRequest,
      dir: own,
      own,
      attested,
      sessionStore,
    });

    expect(store).toBe(sessionStore);
    expect(store.read(NAME)).toBeUndefined();
  });

  it("a pull request that names another folder is refused, unattested or not", () => {
    const { root, own } = projectOf();
    const foreign = mkdtempSync(join(tmpdir(), "agboss-rescore-foreign-"));
    writeFileSync(join(foreign, NAME), '{"a":1}');
    const sessionStore = replayStoreOf(root, undefined, true);

    for (const attested of [undefined, { ...cacheBodyOf({}, "x", "y"), attestation }]) {
      try {
        rescoreStoreOf({
          trigger: JudgeGateTrigger.PullRequest,
          dir: foreign,
          own,
          attested,
          sessionStore,
        });
        throw new Error("not refused");
      } catch (error) {
        expect(error).toBeInstanceOf(CliError);
        expect(error).toMatchObject({ code: "eval.rescore-cache-unattested" });
      }
    }
  });

  it("a person's own run reads another folder read-only, held to the attestation when it has one", () => {
    const { root, own } = projectOf();
    const foreign = mkdtempSync(join(tmpdir(), "agboss-rescore-foreign-"));
    writeFileSync(join(foreign, NAME), '{"a":1}');
    const sessionStore: ReplayStore = replayStoreOf(root);

    const open = rescoreStoreOf({
      trigger: JudgeGateTrigger.Local,
      dir: foreign,
      own,
      attested: undefined,
      sessionStore,
    });
    const listed = { ...cacheBodyOf({}, "x", "y"), attestation };
    const held = rescoreStoreOf({
      trigger: JudgeGateTrigger.Local,
      dir: foreign,
      own,
      attested: listed,
      sessionStore,
    });

    expect(open).not.toBe(sessionStore);
    expect(open.read(NAME)).toEqual({ a: 1 });
    expect(held.read(NAME)).toBeUndefined();
  });

  it("the project's own folder keeps the session's store for any trigger", () => {
    const { root, own } = projectOf();
    const sessionStore = replayStoreOf(root);

    expect(
      rescoreStoreOf({
        trigger: JudgeGateTrigger.Local,
        dir: own,
        own,
        attested: undefined,
        sessionStore,
      }),
    ).toBe(sessionStore);
  });
});
