import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Class } from "../../../../src/components/injection.js";
import { DatabaseStorage, ObjectStorage, secret } from "../../../../src/index.js";
import { LocalDiskDriver, SqliteDriver } from "../../../../src/storage/drivers.js";
import { hours } from "../../../../src/units/index.js";

/** #1625: the stores of the listed-stores applications: a file each, so that opening one is seen on the disk. */
export const storesFolder = mkdtempSync(join(tmpdir(), "agboss-listed-stores-"));

const sqliteAt = (file: string): Class => {
  @DatabaseStorage({
    name: "shop-database-storage",
    driver: SqliteDriver({ path: join(storesFolder, file) }),
    auditLogTtl: hours(5),
    ledgerEntriesTtl: hours(7),
    idempotencySecret: secret("LISTED_STORES_SECRET_THAT_IS_NOT_SET"),
  })
  class ShopDatabaseStorage {}
  return ShopDatabaseStorage;
};

/** What `@Application` lists: production's. */
export const ProductionStorage = sqliteAt("production.sqlite");
/** What the profile `with-storage` names. */
export const ProfileStorage = sqliteAt("profile.sqlite");
/** What `base.config.ts` names, which every profile is layered over. */
export const BaseStorage = sqliteAt("base.sqlite");

@ObjectStorage({
  name: "shop-object-storage",
  driver: LocalDiskDriver({ directory: join(storesFolder, "objects") }),
})
export class ProductionObjects {}
