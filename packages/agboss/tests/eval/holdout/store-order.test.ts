import { mkdtempSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

// the listing of a directory comes back in the reverse of its order: the store must still read the chain in the order of its numbers
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return {
    ...real,
    readdirSync: ((path: string) => real.readdirSync(path).reverse()) as typeof real.readdirSync,
  };
});

const { createFilesystemHoldoutStore } = await import("../../../src/eval/holdout/index.js");

describe("#1468: the chain is read in the order of its numbers whatever order the file system lists it in", () => {
  it("sorts the listing", async () => {
    const root = mkdtempSync(join(tmpdir(), "agboss-holdout-order-"));
    mkdirSync(join(root, "chain"));
    writeFileSync(join(root, "chain", "0000000001.json"), "second\n");
    writeFileSync(join(root, "chain", "0000000000.json"), "first\n");
    expect(readdirSync(join(root, "chain"))[0]).toBe("0000000001.json");
    expect(await createFilesystemHoldoutStore(root).readChain()).toBe("first\nsecond\n");
  });
});
