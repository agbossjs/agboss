/**
 * #1689 — a process that dies while the local-disk file store writes leaves a temporary file: it stops no sweep, an erasure of
 * its owner takes it, and else a sweep does, once nobody can be writing it any more.
 */
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ErasureKind, type ErasureScope } from "../../src/infrastructure/execution-erasure.js";
import { LocalDiskFileRepository } from "../../src/infrastructure/local-disk-file.repository.js";
import { completion, fileOf, NINE } from "../../src/testing/contracts/file-contract-support.js";
import { minutes } from "../../src/units/index.js";

const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex");
const target = (scope: ErasureScope, roots: readonly string[]) => ({
  scope,
  keys: () => Promise.resolve({ roots, threads: [] }),
});

let folder = "";
let store: LocalDiskFileRepository;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "agboss-cut-writes-"));
  store = new LocalDiskFileRepository({ kind: "local-disk", directory: folder });
});
afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

const marks = (): string => join(folder, "completed-owners");
const temporary = (): readonly string[] =>
  readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".tmp"))
    .sort();
/** A sweep at nine with no workflow's cutoff: a file goes by its own ttl alone. */
const sweep = { now: NINE, cutoffsByWorkflow: new Map<string, Date>() };

describe("a write to the local-disk file store that died", () => {
  it("cut short among the completions, it stops neither sweep: a file whose ttl is up goes, an orphan too", async () => {
    await store.save(fileOf({ ttl: minutes(1) }));
    await store.save(fileOf({ ownerId: "nobody", fileId: "nobody.0", createdAt: new Date(0) }));
    await store.markOwnerCompleted(completion("task-1", new Date(NINE.getTime() - minutes(2))));
    writeFileSync(join(marks(), "a.b.json.0.tmp"), "");

    expect(await store.deleteExpired(sweep)).toBe(1);
    expect(
      await store.deleteOrphans({ createdBefore: NINE, isLive: () => Promise.resolve(false) }),
    ).toBe(1);
  });

  it("whole, it goes with its owner's erasure; another owner's stays", async () => {
    for (const owner of ["task-1", "task-2"])
      await store.markOwnerCompleted(completion(owner, NINE));
    for (const name of readdirSync(marks()))
      copyFileSync(join(marks(), name), join(marks(), `${name}.0.tmp`));

    await store.deleteByOwner({ tenantId: "default", ownerId: "task-1" });

    expect(readdirSync(marks())).toHaveLength(2);
    expect(temporary()).toHaveLength(1);
  });

  it("a sweep takes it past 30 minutes, a completion's and a file's, and leaves one that may be at work", async () => {
    await store.save(fileOf());
    await store.markOwnerCompleted(completion("task-1", NINE));
    const folders = readdirSync(folder);
    for (const inside of folders)
      for (const [name, age] of [
        ["old.tmp", minutes(30) + 1],
        ["young.tmp", minutes(30)],
      ] as const) {
        const path = join(folder, inside, name);
        writeFileSync(path, "x");
        const at = new Date(NINE.getTime() - age);
        utimesSync(path, at, at);
      }

    expect(await store.deleteExpired(sweep)).toBe(0);

    expect(folders).toHaveLength(2);
    expect(temporary()).toEqual(folders.map((inside) => join(inside, "young.tmp")).sort());
    expect(await store.findMetadata(fileOf())).toBeDefined();
  });

  it("a tenant's erasure leaves nothing of an interrupted write in its folder and never touches neighbour folders", async () => {
    const neighbours = ["acme2", "acme/sub", "acme%2f"] as const;
    for (const tenantId of ["acme", ...neighbours]) {
      await store.save(fileOf({ tenantId, ownerId: "run-1", fileId: "f-1" }));
    }
    const acmeDir = join(folder, hashOf("acme"));
    const orphanBin = join(acmeDir, `${hashOf("cut-file")}.${hashOf("secret")}.bin`);
    const youngTmp = join(acmeDir, `${hashOf("cut-file")}.json.0.tmp`);
    writeFileSync(orphanBin, "secret bytes");
    writeFileSync(youngTmp, "{");

    // plant a symlink inside acme pointing at acme2's file
    const acme2Dir = join(folder, hashOf("acme2"));
    const acme2Meta = join(acme2Dir, `${hashOf("f-1")}.json`);
    symlinkSync(acme2Meta, join(acmeDir, "escape-link"));

    await store.eraseData(target({ kind: ErasureKind.Tenant, tenantId: "acme" }, []));

    expect(existsSync(acmeDir)).toBe(false);
    for (const tenantId of neighbours) {
      expect(await store.findMetadata({ tenantId, fileId: "f-1" })).toBeDefined();
    }
  });

  it("a tenant's erasure does not follow a symlinked tenant folder into a neighbour's folder", async () => {
    const victimDir = join(folder, "victim");
    mkdirSync(victimDir, { recursive: true });
    const victimFile = join(victimDir, "keep.txt");
    writeFileSync(victimFile, "stay");
    symlinkSync(victimDir, join(folder, hashOf("acme")));

    await store.eraseData(target({ kind: ErasureKind.Tenant, tenantId: "acme" }, []));

    expect(existsSync(victimFile)).toBe(true);
  });

  it("an owner's erasure removes bytes written without metadata and leaves neighbour owners alone", async () => {
    const victim = fileOf({ tenantId: "acme", ownerId: "run-1", fileId: "run-1.0" });
    await store.save(victim);
    // simulate a second save of run-1 that wrote its bytes and died before writing its metadata
    const cut = fileOf({ tenantId: "acme", ownerId: "run-1", fileId: "run-1.1" });
    const acmeDir = join(folder, hashOf("acme"));
    const cutBin = join(acmeDir, `${hashOf(cut.fileId)}.${cut.sha256}.bin`);
    const cutTmp = join(acmeDir, `${hashOf(cut.fileId)}.json.0.tmp`);
    await store.save(cut);
    rmSync(join(acmeDir, `${hashOf(cut.fileId)}.json`));
    writeFileSync(cutTmp, "{");

    // neighbours whose ids share prefixes or separators
    for (const ownerId of ["run-10", "run-1/sub"]) {
      await store.save(fileOf({ tenantId: "acme", ownerId, fileId: `${ownerId}.0` }));
    }

    await store.eraseData(
      target({ kind: ErasureKind.Owner, tenantId: "acme", ownerId: "u-1" }, ["run-1"]),
    );

    expect(existsSync(cutBin)).toBe(false);
    expect(existsSync(cutTmp)).toBe(false);
    expect(await store.findMetadata(victim)).toBeUndefined();
    for (const ownerId of ["run-10", "run-1/sub"]) {
      expect(await store.findMetadata({ tenantId: "acme", fileId: `${ownerId}.0` })).toBeDefined();
    }
  });

  it("an owner's erasure does not follow a symlinked owner index or remove another owner's conflicting file", async () => {
    const kept = fileOf({ tenantId: "acme", ownerId: "run-2", fileId: "shared.0", text: "kept" });
    await store.save(kept);
    // simulate run-1 losing a conflicting save on shared.0 and leaving an owner marker
    const acmeDir = join(folder, hashOf("acme"));
    const run1Dir = join(acmeDir, "owners", hashOf("run-1"));
    mkdirSync(run1Dir, { recursive: true });
    writeFileSync(join(run1Dir, hashOf("shared.0")), "");

    await store.eraseData(
      target({ kind: ErasureKind.Owner, tenantId: "acme", ownerId: "u-1" }, ["run-1"]),
    );
    expect(await store.findMetadata(kept)).toBeDefined();

    // symlinked owner directory pointing at run-2's index
    const victimDir = join(folder, "victim-owner");
    mkdirSync(victimDir, { recursive: true });
    const victimFile = join(victimDir, "stay");
    writeFileSync(victimFile, "stay");
    symlinkSync(victimDir, run1Dir);

    await store.eraseData(
      target({ kind: ErasureKind.Owner, tenantId: "acme", ownerId: "u-1" }, ["run-1"]),
    );
    expect(existsSync(victimFile)).toBe(true);
  });

  it("an owner's erasure does not follow a symlinked owners/ directory", async () => {
    const acmeDir = join(folder, hashOf("acme"));
    mkdirSync(acmeDir, { recursive: true });
    const outside = join(folder, "outside");
    const fakeOwnerDir = join(outside, hashOf("run-1"));
    mkdirSync(fakeOwnerDir, { recursive: true });
    const victimFile = join(fakeOwnerDir, "stay");
    writeFileSync(victimFile, "stay");
    symlinkSync(outside, join(acmeDir, "owners"));

    await store.eraseData(
      target({ kind: ErasureKind.Owner, tenantId: "acme", ownerId: "u-1" }, ["run-1"]),
    );

    expect(existsSync(victimFile)).toBe(true);
  });

  it("an owner's erasure keeps a file and rejects when its metadata is a symlink or unreadable", async () => {
    const acmeDir = join(folder, hashOf("acme"));
    const run1Dir = join(acmeDir, "owners", hashOf("run-1"));
    mkdirSync(run1Dir, { recursive: true });
    const fileHash = hashOf("linked.0");
    writeFileSync(join(run1Dir, fileHash), "");
    const binPath = join(acmeDir, `${fileHash}.${hashOf("bytes")}.bin`);
    writeFileSync(binPath, "bytes");

    const outsideMeta = join(folder, "outside-meta.json");
    writeFileSync(
      outsideMeta,
      JSON.stringify({
        tenantId: "acme",
        fileId: "linked.0",
        ownerId: "run-1",
        mediaType: "text/plain",
        sha256: hashOf("bytes"),
        sizeBytes: 5,
        createdAt: NINE.toISOString(),
      }),
    );
    symlinkSync(outsideMeta, join(acmeDir, `${fileHash}.json`));

    await expect(store.deleteByOwner({ tenantId: "acme", ownerId: "run-1" })).rejects.toThrow();
    expect(existsSync(binPath)).toBe(true);
    expect(existsSync(join(run1Dir, fileHash))).toBe(true);
  });

  it("an owner's erasure keeps bytes without metadata while another owner holds a marker for that file", async () => {
    const acmeDir = join(folder, hashOf("acme"));
    const fileHash = hashOf("shared.0");
    const run1Dir = join(acmeDir, "owners", hashOf("run-1"));
    const run2Dir = join(acmeDir, "owners", hashOf("run-2"));
    mkdirSync(run1Dir, { recursive: true });
    mkdirSync(run2Dir, { recursive: true });
    // run-1 left a marker; run-2 is in flight (has marker + bytes, no metadata yet)
    writeFileSync(join(run1Dir, fileHash), "");
    writeFileSync(join(run2Dir, fileHash), "");
    const inFlightBin = join(acmeDir, `${fileHash}.${hashOf("run2")}.bin`);
    const inFlightTmp = join(acmeDir, `${fileHash}.${hashOf("run2")}.bin.1.tmp`);
    writeFileSync(inFlightBin, "run2");
    writeFileSync(inFlightTmp, "run2");

    await store.eraseData(
      target({ kind: ErasureKind.Owner, tenantId: "acme", ownerId: "u-1" }, ["run-1"]),
    );

    expect(existsSync(inFlightBin)).toBe(true);
    expect(existsSync(inFlightTmp)).toBe(true);
    expect(existsSync(join(run1Dir, fileHash))).toBe(false);
    expect(existsSync(join(run2Dir, fileHash))).toBe(true);

    // once run-2 is erased too (last marker), the bytes go
    await store.eraseData(
      target({ kind: ErasureKind.Owner, tenantId: "acme", ownerId: "u-2" }, ["run-2"]),
    );
    expect(existsSync(inFlightBin)).toBe(false);
    expect(existsSync(inFlightTmp)).toBe(false);
  });

  it("an unreadable metadata file of another tenant does not block a tenant's erasure", async () => {
    await store.save(fileOf({ tenantId: "acme", ownerId: "run-1", fileId: "f-1" }));
    const globexDir = join(folder, hashOf("globex"));
    mkdirSync(globexDir, { recursive: true });
    writeFileSync(join(globexDir, `${hashOf("bad")}.json`), "{broken");

    const done = await store.eraseData(target({ kind: ErasureKind.Tenant, tenantId: "acme" }, []));

    expect(done.erased).toStrictEqual({ files: 1 });
    expect(existsSync(join(folder, hashOf("acme")))).toBe(false);
  });

  it("an unreadable metadata file of another tenant does not block an owner's deletion", async () => {
    await store.save(fileOf({ tenantId: "acme", ownerId: "run-1", fileId: "f-1" }));
    const globexDir = join(folder, hashOf("globex"));
    mkdirSync(globexDir, { recursive: true });
    writeFileSync(join(globexDir, `${hashOf("bad")}.json`), "{broken");

    await store.deleteByOwner({ tenantId: "acme", ownerId: "run-1" });

    expect(await store.findMetadata({ tenantId: "acme", fileId: "f-1" })).toBeUndefined();
  });

  it("removeCutWrites does not follow a symlinked .tmp file", async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), "agboss-cut-outside-"));
    try {
      await store.save(fileOf({ tenantId: "acme", ownerId: "run-1", fileId: "f-1" }));
      const outside = join(outsideDir, "outside.tmp");
      writeFileSync(outside, "stay");
      const old = new Date(NINE.getTime() - minutes(60));
      utimesSync(outside, old, old);
      const acmeDir = join(folder, hashOf("acme"));
      symlinkSync(outside, join(acmeDir, "link.tmp"));

      await store.deleteExpired(sweep);

      expect(existsSync(outside)).toBe(true);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("stray plain files in the store or tenant folder fail no sweep and no erasure of others; a tenant's erasure removes its own", async () => {
    await store.save(fileOf({ tenantId: "acme", ownerId: "run-1", fileId: "f-1" }));
    await store.save(fileOf({ tenantId: "globex", ownerId: "run-1", fileId: "g-1" }));
    const strays = [".DS_Store", "Thumbs.db", "notes.txt~"] as const;
    const acmeDir = join(folder, hashOf("acme"));
    for (const name of strays) {
      writeFileSync(join(folder, name), "stray");
      writeFileSync(join(acmeDir, name), "stray");
    }

    expect(await store.deleteExpired(sweep)).toBe(0);
    expect(
      await store.deleteOrphans({
        createdBefore: new Date(0),
        isLive: () => Promise.resolve(true),
      }),
    ).toBe(0);
    expect(
      await store.holdsDataOf({ tenantId: "acme", rootExecutionId: "run-1", executionIds: [] }),
    ).toBe(true);

    await store.eraseData(target({ kind: ErasureKind.Tenant, tenantId: "globex" }, []));
    expect(existsSync(join(folder, ".DS_Store"))).toBe(true);
    expect(existsSync(join(acmeDir, ".DS_Store"))).toBe(true);

    await store.eraseData(target({ kind: ErasureKind.Tenant, tenantId: "acme" }, []));
    expect(existsSync(acmeDir)).toBe(false);
    expect(existsSync(join(folder, ".DS_Store"))).toBe(true);
  });
});
