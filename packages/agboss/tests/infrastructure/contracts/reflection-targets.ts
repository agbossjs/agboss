import { InMemoryReflectionRollupRepository } from "../../../src/infrastructure/in-memory-reflection-rollup.repository.js";
import { treeKeyOf } from "../../../src/infrastructure/in-memory-database.js";
import type { ReflectionRollupRepository } from "../../../src/infrastructure/reflection-rollup.repository.js";
import { SqliteReflectionRollupRepository } from "../../../src/infrastructure/sqlite/sqlite-reflection-rollup.repository.js";
import type { ReflectionRollupTarget } from "../../../src/testing/contracts/index.js";
import { inMemoryTarget, sqliteTarget, type InstanceSeam } from "./store-kinds.js";

/** The core's reflection rollup stores as targets of their contract (#1664), with the fence row the lease store would write. */

const built = (seam: InstanceSeam | undefined): InstanceSeam => {
  if (seam === undefined) throw new Error("no instance was built yet");
  return seam;
};

/** The in-memory store, or one built from the same database by `make`. */
export function inMemoryReflection(
  make: (seam: InstanceSeam) => ReflectionRollupRepository = ({ database }) =>
    new InMemoryReflectionRollupRepository(database),
): ReflectionRollupTarget {
  let last: InstanceSeam | undefined;
  return {
    ...inMemoryTarget((seam) => {
      last = seam;
      return make(seam);
    }),
    markTreeErased: ({ tenantId, rootExecutionId }) => {
      const { treeFences } = built(last).database;
      treeFences.set(treeKeyOf(tenantId, rootExecutionId), { erasedAt: 1 });
    },
  };
}

/** The SQLite store. */
export function sqliteReflection(): ReflectionRollupTarget {
  let last: InstanceSeam | undefined;
  return {
    ...sqliteTarget((seam) => {
      last = seam;
      return new SqliteReflectionRollupRepository(seam.connection());
    }),
    markTreeErased: ({ tenantId, rootExecutionId }) => {
      built(last)
        .connection()
        .database.prepare(
          "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, erased_at) VALUES (?, ?, 1)",
        )
        .run(tenantId, rootExecutionId);
    },
  };
}
