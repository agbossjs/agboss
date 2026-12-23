import type { DatabaseSync } from "node:sqlite";
import type { BuildStore } from "./build-types.js";
import { inTransaction } from "./builds-rows.js";

/** The build identity of ended trees, removed with them (#1661). */
export function forgetting(db: DatabaseSync): Pick<BuildStore, "forgetExecutionBuilds"> {
  return {
    forgetExecutionBuilds: (trees) =>
      Promise.resolve(
        inTransaction(db, () => {
          const remove = db.prepare(
            "DELETE FROM agboss_execution_builds WHERE tenant_id = ? AND root_execution_id = ?",
          );
          return trees.reduce(
            (removed, tree) =>
              removed + Number(remove.run(tree.tenantId, tree.rootExecutionId).changes),
            0,
          );
        }),
      ),
  };
}
