import type { PauseActor } from "../channels/pause-contexts.js";
import { invalidDto } from "../dto/errors.js";
import { checkedCallers } from "../flow/context/context-values.js";
import type { ThreadAccess } from "../run/thread.js";

/**
 * Who an interrupt (`app.cancel`, `app.stop`, `app.pause`, `app.unpause`) is for and who asked (#1624): the
 * caller's `ownerId` (the thread's access key), or an audited operator's `actor` — with `anyOwner` the operator
 * reaches a thread whatever its owner is, never without being named.
 */
export interface OperatorCaller {
  /** The caller's own owner key; with `anyOwner` there is none. */
  readonly ownerId: string | undefined;
  /** Who the status history names: the operator when one is given (#1471 guards it), else the owner. */
  readonly audit: string | undefined;
  /** The operator's override: the thread's owner is not compared. */
  readonly anyOwner: boolean;
}

/** What an interrupt's options carry about its caller. */
export interface OperatorCallerOptions {
  readonly tenantId?: string | undefined;
  readonly ownerId?: string | undefined;
  readonly actor?: PauseActor | undefined;
  readonly anyOwner?: boolean | undefined;
}

/**
 * The caller of an interrupt, checked before any store is touched (a key's text for the owner, the actor's id and
 * organisation; `anyOwner` only with an `actor` and without an `ownerId`): `ValidationError.DtoInvalid` otherwise.
 */
export function operatorCallerOf(
  dto: string,
  tenantId: string,
  options: OperatorCallerOptions,
): OperatorCaller {
  const { ownerId, actor, anyOwner } = options;
  checkedCallers(dto, { tenantId, ownerId, actor });
  if (actor?.id.trim() === "")
    throw invalidDto({
      dto,
      issues: [{ path: "actor.id", reason: "an operator is named by a non-blank id" }],
    });
  if (anyOwner !== undefined && typeof anyOwner !== "boolean")
    throw invalidDto({ dto, issues: [{ path: "anyOwner", reason: "anyOwner is true or false" }] });
  if (anyOwner === true && (actor === undefined || ownerId !== undefined))
    throw invalidDto({
      dto,
      issues: [
        {
          path: "anyOwner",
          reason:
            "anyOwner needs an actor (who the operator is) and excludes ownerId: name the operator, not an owner",
        },
      ],
    });
  return { ownerId, audit: actor?.id ?? ownerId, anyOwner: anyOwner === true };
}

/** What the caller of an interrupt may touch of `thread`: its own, or — an operator with `anyOwner` — whoever's it is. */
export const accessOf = (
  thread: Pick<ThreadAccess, "tenantId" | "threadId">,
  { ownerId, anyOwner }: OperatorCaller,
): ThreadAccess => ({ ...thread, ownerId, ...(anyOwner ? { anyOwner: true as const } : {}) });
