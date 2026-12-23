/**
 * #1400: the erasure contract's frozen writer of `a2aFiles.save` — added for a file store that keeps its rows in a
 * database and fences an erased tree (`fencesLateFiles`), left out for the stores of one host and of a bucket, which have no
 * such fence. Run here on the SQLite world with a folder store that fences, and with one that does not.
 */
import { describe, expect, it } from "vitest";
import {
  ErasureKind,
  type ErasureTarget,
  type StoreErasure,
} from "../../src/infrastructure/execution-erasure.js";
import type { NewFile } from "../../src/infrastructure/file.repository.js";
import { LocalDiskFileRepository } from "../../src/infrastructure/local-disk-file.repository.js";
import { erasureCases } from "../../src/testing/contracts/erasure-cases.js";
import type { ErasureContractTarget } from "../../src/testing/contracts/erasure-data.js";
import { sqliteErasureTarget } from "./contracts/erasure-world.js";

/** A folder store (its state public: the contract's tracked stores are proxies) that refuses a file of an owner it erased: the fence a database store keeps in its rows. */
class FencedFiles extends LocalDiskFileRepository {
  readonly erased = new Set<string>();

  override async save(file: NewFile): Promise<void> {
    if (this.erased.has(`${file.tenantId}/${file.ownerId}`))
      throw new Error("the tree was erased: its file is refused");
    await super.save(file);
  }

  override async eraseData(target: ErasureTarget): Promise<StoreErasure> {
    if (target.scope.kind !== ErasureKind.Tenant)
      for (const ownerId of (await target.keys()).roots)
        this.erased.add(`${target.scope.tenantId}/${ownerId}`);
    return await super.eraseData(target);
  }
}

/** The SQLite world of the contract, its folder store `make`'s. */
const targetWith = (
  make: (directory: string) => LocalDiskFileRepository,
  fencesLateFiles: boolean,
): ErasureContractTarget => ({ ...sqliteErasureTarget(make), fencesLateFiles });

const lateFileCase = (target: ErasureContractTarget) =>
  erasureCases(target).find((one) => one.name.includes("a2aFiles.save"));

describe("#1400: the late write of a file in the erasure contract", () => {
  it("is a case only for a target that says its file store fences an erased tree", () => {
    expect(
      lateFileCase(targetWith((d) => new FencedFiles({ kind: "local-disk", directory: d }), false)),
    ).toBeUndefined();
    expect(
      lateFileCase(targetWith((d) => new FencedFiles({ kind: "local-disk", directory: d }), true)),
    ).toBeDefined();
  });

  it("passes on a file store that refuses the frozen writer's file", async () => {
    const one = lateFileCase(
      targetWith((d) => new FencedFiles({ kind: "local-disk", directory: d }), true),
    );

    await expect(one?.run()).resolves.toBeUndefined();
  });

  it("fails on a file store that keeps it: its canary is in the raw rows", async () => {
    const one = lateFileCase(
      targetWith((d) => new LocalDiskFileRepository({ kind: "local-disk", directory: d }), true),
    );

    await expect(one?.run()).rejects.toThrow(/written after the erasure/);
  });
});
