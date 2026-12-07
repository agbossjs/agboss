/**
 * #863: `agboss eval prune-cache` — the flat cleanup of the derived caches: what is older than `--max-age` goes, then the
 * oldest of the rest until a folder fits `--max-size`; regular files directly in the folder only, never a link, never a
 * folder below it, never anything outside it.
 */
import {
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  existsSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { doomedOf } from "../../src/eval/prune-cache-cli.js";
import { agboss, envelope } from "../cli/agboss.js";

const DAY = 86_400_000;
const file = (name: string, ageDays: number, bytes: number, now: number) => ({
  path: name,
  bytes,
  modifiedAt: now - ageDays * DAY,
});

describe("doomedOf", () => {
  const now = Date.UTC(2026, 11, 4);

  it("removes what is older than the age, and exactly that when no size is asked", () => {
    const files = [file("old", 9, 10, now), file("edge", 7, 10, now), file("new", 1, 10, now)];

    expect(doomedOf(files, { now, maxAgeMs: 7 * DAY }).map((one) => one.path)).toEqual(["old"]);
  });

  it("then removes the oldest of the rest until the folder fits the size", () => {
    const files = [file("a", 3, 60, now), file("b", 2, 60, now), file("c", 1, 60, now)];

    expect(
      doomedOf(files, { now, maxAgeMs: 7 * DAY, maxBytes: 100 }).map((one) => one.path),
    ).toEqual(["a", "b"]);
    expect(doomedOf(files, { now, maxAgeMs: 7 * DAY, maxBytes: 180 })).toEqual([]);
    expect(
      doomedOf([file("x", 9, 500, now), file("y", 1, 50, now)], {
        now,
        maxAgeMs: 7 * DAY,
        maxBytes: 100,
      }).map((one) => one.path),
    ).toEqual(["x"]);
  });
});

function project() {
  const dir = mkdtempSync(join(tmpdir(), "agboss-prune-"));
  writeFileSync(join(dir, "package.json"), "{}");
  const cache = join(dir, ".agboss", "eval-cache");
  mkdirSync(cache, { recursive: true });
  const make = (folder: string, name: string, ageDays: number, text = "{}") => {
    const path = join(folder, name);
    writeFileSync(path, text);
    const at = new Date(Date.now() - ageDays * DAY);
    utimesSync(path, at, at);
    return path;
  };
  return { dir, cache, make };
}

describe("agboss eval prune-cache", () => {
  it("removes the verdicts older than --max-age and keeps the rest; a folder below and a link are never touched", async () => {
    const { dir, cache, make } = project();
    const old = make(cache, "old.json", 10);
    const fresh = make(cache, "fresh.json", 1);
    mkdirSync(join(cache, "nested"));
    const nested = make(join(cache, "nested"), "deep.json", 30);
    const outside = make(dir, "outside.json", 30);
    symlinkSync(outside, join(cache, "link.json"));

    const call = await agboss(["eval", "prune-cache", "--max-age", "7d", "--json"], dir);

    expect(call.code).toBe(0);
    expect(envelope(call).result).toMatchObject({ removed: 1, kept: 1, files: [old] });
    expect([old, fresh, nested, outside].map((one) => existsSync(one))).toEqual([
      false,
      true,
      true,
      true,
    ]);
    expect(existsSync(join(cache, "link.json"))).toBe(true);
  });

  it("--max-size keeps the newest files within the megabytes; --replay-cache prunes that folder too", async () => {
    const { dir, make } = project();
    const replay = join(dir, "replay");
    mkdirSync(replay);
    const big = "x".repeat(700_000);
    const older = make(replay, "older.json", 2, big);
    const newer = make(replay, "newer.json", 1, big);

    const call = await agboss(
      ["eval", "prune-cache", "--max-size", "1", "--replay-cache", "replay", "--json"],
      dir,
    );

    expect(call.code).toBe(0);
    expect([older, newer].map((one) => existsSync(one))).toEqual([false, true]);
  });

  it("a folder that is not there is nothing to prune; a bad option is a usage error that removes nothing", async () => {
    const { dir, cache, make } = project();
    const old = make(cache, "old.json", 90);

    expect((await agboss(["eval", "prune-cache", "--max-age", "forever"], dir)).code).toBe(2);
    expect((await agboss(["eval", "prune-cache", "--max-size", "0"], dir)).code).toBe(2);
    expect(existsSync(old)).toBe(true);
    const empty = project();
    expect((await agboss(["eval", "prune-cache", "--json"], empty.dir)).code).toBe(0);
  });

  it("a linked .agboss or a linked eval-cache pointing outside the project: nothing outside goes, exit non-zero with the reason", async () => {
    const aside = mkdtempSync(join(tmpdir(), "agboss-prune-outside-"));
    const victim = join(aside, "victim.json");
    writeFileSync(victim, "{}");
    const old = new Date(Date.now() - 90 * DAY);
    utimesSync(victim, old, old);

    const linkedCache = project();
    rmSync(linkedCache.cache, { recursive: true });
    symlinkSync(aside, linkedCache.cache);
    const linkedParent = project();
    rmSync(join(linkedParent.dir, ".agboss"), { recursive: true });
    symlinkSync(aside, join(linkedParent.dir, ".agboss"));
    mkdirSync(join(aside, "eval-cache"));
    const deep = join(aside, "eval-cache", "deep.json");
    writeFileSync(deep, "{}");
    utimesSync(deep, old, old);

    for (const { dir } of [linkedCache, linkedParent]) {
      const call = await agboss(["eval", "prune-cache", "--max-age", "1d", "--json"], dir);
      expect(call.code).not.toBe(0);
      expect(JSON.stringify(envelope(call))).toContain("symbolic link");
    }
    expect([victim, deep].map((one) => existsSync(one))).toEqual([true, true]);
  });
});
