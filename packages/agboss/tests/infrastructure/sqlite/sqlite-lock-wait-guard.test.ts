/**
 * Structural guard (payment-grade): a write transaction of a SQLite file is begun in one of a few places only. A
 * `BEGIN IMMEDIATE` (or `inImmediateTransaction`) anywhere else runs on a connection whose `busy_timeout` is 0 and
 * answers `database is locked` when another process holds the file — instead of waiting through
 * `SqliteConnection.serve` / `whileBusy` and failing with `StoreError.LockTimeout`. A new site must be listed here
 * with the reason it is safe, or go through `connection.transaction` inside a served operation.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../../../src", import.meta.url));

/** The files that may begin a transaction themselves, how many sites each has, and why that is safe. */
const SANCTIONED: Readonly<Record<string, { readonly sites: number; readonly why: string }>> = {
  "infrastructure/sqlite/sqlite-attempt.ts": {
    sites: 3,
    why: "the helper itself: the clean attempt of the gate and inImmediateTransaction, run inside whileBusy",
  },
  "infrastructure/sqlite/sqlite-connection.ts": {
    sites: 2,
    why: "connection.transaction (called inside a served operation) and ensureSchema (startupWork, bounded wait)",
  },
  "infrastructure/sqlite/sqlite-hold.ts": {
    sites: 1,
    why: "the runOnce hold: its BEGIN IMMEDIATE is inside whileBusy",
  },
  "infrastructure/sqlite/sqlite-schema-version.ts": {
    sites: 1,
    why: "the stamp at open: synchronous startup under the open's busy timeout",
  },
  "infrastructure/sqlite/sqlite-baseline-schema.ts": {
    sites: 1,
    why: "the baseline DDL at open: synchronous startup under the open's busy timeout",
  },
  "turns/schema.ts": {
    sites: 1,
    why: "the Turn tables' migration: startupWork on the shared connection, the open of a file of its own",
  },
  "turns/write-transaction.ts": {
    sites: 1,
    why: "Turn store writes (threads.ts, writes.ts), begun in the synchronous part of each method: reached only through the gated SqliteExecutionRecordRepository (tests/infrastructure/sqlite/sqlite-write-lock-wait.test.ts)",
  },
  "turns/builds-rows.ts": {
    sites: 1,
    why: "build store writes: reached only through servedBuildStore (tests/resume/build-store-lock.test.ts)",
  },
  "turns/idle-threads.ts": {
    sites: 1,
    why: "the idle sweep's removal: each group is served again by connection.serve",
  },
  "turns/prune-turns.ts": {
    sites: 1,
    why: "the sliding window's removal of one Turn with its pause answers: each Turn is served again by connection.serve (the same `served` as the idle sweep's groups)",
  },
  "infrastructure/turn-store-actors.ts": {
    sites: 1,
    why: "a Turn store of a file of its own (never the shared connection: that store anonymises through its connection)",
  },
  "rag/sqlite-fts-schema.ts": {
    sites: 1,
    why: "the knowledge base's own index file: schema at open under its busy timeout, a typed LockTimeout is not needed for a rebuildable index",
  },
  "rag/sqlite-fts-write.ts": {
    sites: 2,
    why: "the knowledge base's own index file: the write phase is inside whileBusy, the scope deletion maps a busy answer to StoreError.LockTimeout",
  },
};

const SITE = /exec\(\s*["'`]BEGIN\b|\binImmediateTransaction\(/g;

function sourcesUnder(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sourcesUnder(join(folder, entry.name))
      : entry.name.endsWith(".ts")
        ? [join(folder, entry.name)]
        : [],
  );
}

/** The sites of a file: comments are not code. */
function sitesOf(file: string): number {
  const code = readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  return [...code.matchAll(SITE)].length;
}

describe("a transaction of a SQLite file is begun only where the lock wait covers it", () => {
  const found = new Map<string, number>();
  for (const file of sourcesUnder(SRC)) {
    const sites = sitesOf(file);
    if (sites > 0) found.set(relative(SRC, file), sites);
  }

  it("no file outside the sanctioned list calls BEGIN IMMEDIATE or inImmediateTransaction", () => {
    const unlisted = [...found.keys()].filter((file) => !(file in SANCTIONED));
    expect(unlisted).toEqual([]);
  });

  it("a sanctioned file has exactly the sites it was reviewed with", () => {
    const counts = Object.fromEntries(
      Object.keys(SANCTIONED).map((file) => [file, found.get(file) ?? 0]),
    );
    const expected = Object.fromEntries(
      Object.entries(SANCTIONED).map(([file, { sites }]) => [file, sites]),
    );
    expect(counts).toEqual(expected);
  });
});
