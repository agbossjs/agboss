/**
 * #863 PR C: the replay cache's folder, `.agboss/eval-cache/` — refused as a whole when it is a link (or sits under one) or
 * when git tracks a file of it; entries are flat files written whole (a temporary file, then a rename); a name that is not
 * exactly `replay-<kind>-<hex>.json`, a link, a folder, an oversize or a non-JSON file is never an entry.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  replayEntryOf,
  replayFileOf,
  replayManifestOf,
  type ReplayKeyParts,
} from "@agboss/core/internal";
import { CliError } from "../../src/cli/errors.js";
import { checkedCacheDirOf, MAX_ENTRY_BYTES, replayStoreOf } from "../../src/eval/replay-store.js";

const digest = (char: string): string => char.repeat(64);

const projectOf = (isGit = true): string => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agboss-replay-store-")));
  if (isGit) execFileSync("git", ["init", "-q"], { cwd: root, stdio: "ignore" });
  return root;
};

const manifest = replayManifestOf({ core: digest("a") });
const keyParts: ReplayKeyParts = {
  kind: "run",
  suite: "s",
  caseName: "c",
  caseIdentity: digest("c"),
  judge: null,
  artifacts: null,
  runIndex: 1,
  variantIndex: null,
  visitNumber: 1,
  copyNumber: null,
  itemIndex: null,
  quorumGroup: null,
  profile: null,
  clockEpoch: null,
  chaos: null,
  manifest: "",
};
const fileOf = (): string => replayFileOf({ ...keyParts, manifest: digest("m") });

const refusal = (run: () => unknown): CliError => {
  try {
    run();
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("not refused");
};

describe("the cache folder is checked before anything is read or written", () => {
  it("a symbolic link in place of .agboss/eval-cache is refused: nothing is written through it", () => {
    const root = projectOf();
    const elsewhere = mkdtempSync(join(tmpdir(), "agboss-replay-elsewhere-"));
    mkdirSync(join(root, ".agboss"));
    symlinkSync(elsewhere, join(root, ".agboss", "eval-cache"));

    const error = refusal(() => replayStoreOf(root));

    expect(error).toMatchObject({ kind: "usage", code: "eval.replay-cache-link" });
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it("a symbolic link in place of .agboss itself is refused too", () => {
    const root = projectOf();
    const elsewhere = mkdtempSync(join(tmpdir(), "agboss-replay-elsewhere-"));
    symlinkSync(elsewhere, join(root, ".agboss"));

    expect(refusal(() => checkedCacheDirOf(root))).toMatchObject({
      code: "eval.replay-cache-link",
    });
  });

  it("a cache that git tracks is refused as a whole, with exit 7: a committed entry is another machine's claim", () => {
    const root = projectOf();
    mkdirSync(join(root, ".agboss", "eval-cache"), { recursive: true });
    writeFileSync(join(root, ".agboss", "eval-cache", fileOf()), "{}");
    execFileSync("git", ["add", "-f", ".agboss"], { cwd: root, stdio: "ignore" });

    const error = refusal(() => replayStoreOf(root));

    expect(error).toMatchObject({ kind: "gate", code: "eval.cache-tracked-in-git" });
    expect(error.message).toContain("never replayed");
  });

  it("a project with no cache yet, or outside git, has a folder to write to", () => {
    for (const isGit of [true, false]) {
      const root = projectOf(isGit);

      expect(checkedCacheDirOf(root)).toBe(join(root, ".agboss", "eval-cache"));
    }
  });
});

describe("the store reads and writes flat entries", () => {
  const entryFor = () => {
    const key = { ...keyParts, manifest: digest("0") };
    return { key, file: replayFileOf(key) };
  };

  it("writes an entry whole, through a temporary file that is gone after, readable only by its owner; reads it back", () => {
    const root = projectOf();
    const store = replayStoreOf(root);
    const { key, file } = entryFor();
    const written = replayEntryOf(
      { ...key, manifest: digest("0") },
      manifest,
      { v: 1 },
      new Date(),
    );

    // an entry of a key made of another manifest is not recorded by the core; the store writes any value it is given
    store.write(
      file,
      written ?? { schema: 1, kind: "run", manifest, recordedAt: "2026-01-01T00:00:00.000Z" },
    );

    const dir = join(root, ".agboss", "eval-cache");
    expect(readdirSync(dir)).toEqual([file]);
    expect(statSync(join(dir, file)).mode & 0o077).toBe(0);
    expect(store.read(file)).toMatchObject({ schema: 1 });
    expect(readFileSync(join(dir, file), "utf8").endsWith("\n")).toBe(true);
  });

  it("a name that is not exactly an entry's is never opened or written: a path, an absolute name, another case, an extension", () => {
    const root = projectOf();
    const store = replayStoreOf(root);
    writeFileSync(join(root, "secret.json"), '{"schema":1}');
    const names = [
      "../../secret.json",
      "../secret.json",
      join(root, "secret.json"),
      "replay-run-ABC.json",
      `replay-run-${"a".repeat(32)}.json.bak`,
      `replay-other-${"a".repeat(32)}.json`,
      `sub/replay-run-${"a".repeat(32)}.json`,
      `replay-run-${"a".repeat(32)}.json\n`,
    ];

    for (const name of names) {
      expect(store.read(name), name).toBeUndefined();
      expect(() => {
        store.write(name, { schema: 1, kind: "run", manifest, recordedAt: "x" });
      }, name).toThrow(/entry/u);
    }
    expect(readdirSync(root).filter((one) => one !== ".git")).toEqual(["secret.json"]);
  });

  it("a file that is not an entry reads as none: a link (never followed), a folder, an oversize file, text that is not JSON", () => {
    const root = projectOf();
    const store = replayStoreOf(root);
    const dir = join(root, ".agboss", "eval-cache");
    mkdirSync(dir, { recursive: true });
    const name = (char: string): string => `replay-run-${char.repeat(32)}.json`;
    writeFileSync(join(root, "target.json"), '{"schema":1}');
    symlinkSync(join(root, "target.json"), join(dir, name("1")));
    mkdirSync(join(dir, name("2")));
    writeFileSync(join(dir, name("3")), Buffer.alloc(MAX_ENTRY_BYTES + 1, 0x20));
    writeFileSync(join(dir, name("4")), "not json");
    writeFileSync(join(dir, name("5")), '{"schema":1}');

    expect(store.read(name("1"))).toBeUndefined();
    expect(store.read(name("2"))).toBeUndefined();
    expect(store.read(name("3"))).toBeUndefined();
    expect(store.read(name("4"))).toBeUndefined();
    expect(store.read(name("5"))).toEqual({ schema: 1 });
    expect(store.read(name("6"))).toBeUndefined();
  });

  it("a link standing in an entry's place is never written through: the target is untouched", () => {
    const root = projectOf();
    const store = replayStoreOf(root);
    const dir = join(root, ".agboss", "eval-cache");
    mkdirSync(dir, { recursive: true });
    const target = join(root, "victim.txt");
    writeFileSync(target, "precious");
    const name = `replay-run-${"1".repeat(32)}.json`;
    symlinkSync(target, join(dir, name));

    expect(() => {
      store.write(name, { schema: 1, kind: "run", manifest, recordedAt: "x" });
    }).toThrow(/link/u);

    expect(readFileSync(target, "utf8")).toBe("precious");
  });

  it("the folder swapped for a link between the first check and the write is caught again at the write", () => {
    const root = projectOf();
    const store = replayStoreOf(root);
    const elsewhere = mkdtempSync(join(tmpdir(), "agboss-replay-swap-"));
    mkdirSync(join(root, ".agboss"));
    symlinkSync(elsewhere, join(root, ".agboss", "eval-cache"));

    expect(() => {
      store.write(`replay-run-${"1".repeat(32)}.json`, {
        schema: 1,
        kind: "run",
        manifest,
        recordedAt: "x",
      });
    }).toThrow(/symbolic link/u);

    expect(readdirSync(elsewhere)).toEqual([]);
    expect(existsSync(join(elsewhere, `replay-run-${"1".repeat(32)}.json`))).toBe(false);
  });

  it("an interrupted write leaves no temporary file behind", () => {
    const root = projectOf();
    const store = replayStoreOf(root);
    const dir = join(root, ".agboss", "eval-cache");
    mkdirSync(dir, { recursive: true });
    const name = `replay-run-${"1".repeat(32)}.json`;
    // a folder in the entry's place: the rename fails after the temporary file was written
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, "keep"), "x");

    expect(() => {
      store.write(name, { schema: 1, kind: "run", manifest, recordedAt: "x" });
    }).toThrow();

    expect(readdirSync(dir)).toEqual([name]);
  });
});
