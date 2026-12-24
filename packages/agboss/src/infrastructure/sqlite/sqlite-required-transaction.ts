import { runOnceNameOf } from "../../app/idempotency-scope.js";
import { IdempotencyError } from "../../core/error-families/effect-errors.js";
import { ambientHoldScope } from "./sqlite-mutex.js";
import { SqliteTransactionScope, type SqliteTransactionHandle } from "./sqlite-transaction.js";

/** The refusal of `connection.requireTransaction()` where the caller has no transaction of its own on SQLite. */
export function outsideTransaction(): IdempotencyError.OutsideTransaction {
  const name = runOnceNameOf();
  return new IdempotencyError.OutsideTransaction({
    message:
      name === undefined
        ? "requireTransaction() was called outside an Idempotency.runOnce: a repository takes the effect's transaction only inside `execute`"
        : `requireTransaction() was called inside runOnce "${name}", which runs on a store that has no SQLite transaction (an in-memory fenced-effect store): list SqliteFencedEffectRepository, or test the repository on SQLite`,
  });
}

/**
 * The transaction of the `runOnce` the caller is inside of, on whichever file (#1317c): for a
 * repository that holds no `SqliteConnection` of its own. `IdempotencyError.OutsideTransaction`
 * outside one.
 */
export function requireSqliteTransaction(): SqliteTransactionHandle {
  const scope = ambientHoldScope();
  if (scope instanceof SqliteTransactionScope) return scope.handle;
  throw new IdempotencyError.OutsideTransaction({
    message:
      "requireSqliteTransaction() was called outside an Idempotency.runOnce on SQLite: a repository takes the effect's transaction only inside `execute`",
  });
}
