import { ExecutionError } from "../../core/error-families/run-errors.js";
import type { ExecutionContext } from "./execution-context.js";
import { ExecutionContextUnavailableError } from "./errors.js";
import type { Frame, FrameLease } from "./frame.js";

/**
 * The fence of the current step (#471): the lease it runs under, as an external system needs it to
 * refuse a write of an instance that lost the lease — `scopeKey` + `token` written with the step's
 * `idempotencyKey` in one transaction, `incoming >= highest` accepted, `incoming < highest` refused
 * (`fence.fencedError(highest)`). Exactly-once only when the external system checks both atomically;
 * the framework runs a step at least once. Wiki → Several-instances.
 */
export interface ExecutionFence {
  /**
   * `${encodeURIComponent(tenantId)}:${encodeURIComponent(leaseExecutionId)}` — exactly one `:`;
   * the key of the external high-water mark. A public format, never changes.
   */
  readonly scopeKey: string;
  readonly tenantId: string;
  /**
   * The execution whose lease the step runs under: the root (and its `CurrentProcess` children,
   * recursive levels), or a `ChildPlacement.AnyWorker` child itself.
   */
  readonly leaseExecutionId: string;
  /**
   * The lease's `token`: a counter of this one lease key (1, 2, …), not a cluster-wide
   * sequence — it rises with every take (a recovery, a resume, the reclaim after remote children).
   */
  readonly token: number;
  /**
   * The instance that holds the lease at `token` (#1689 review): a fencing store compares it beside the token, so a token
   * handed out again is never a pass for an old holder of it. `undefined` where the lease names none (a test's fence).
   */
  readonly holderInstanceId?: string | undefined;
  /**
   * Until when the holder trusts its lease (#335, #533): the time its store said is left, less a
   * 1 s margin, counted from when it sent the request on its monotonic and its wall clock (the
   * earlier ends it) — shown here on the wall clock, for reading.
   */
  readonly trustedUntil: Date;
  /**
   * Synchronous, no I/O: the lease lost, or its trust ran out (`trustedUntil`, counted on the
   * holder's monotonic and wall clocks) → expires the lease here first (its signal aborts), then
   * throws `ExecutionLeaseLostError`.
   */
  assertHeld(): void;
  /**
   * Renews the lease in the store now: confirmed → the lease's after-renewal checks run (#360: a
   * cancel requested elsewhere is seen before an irreversible call) and it resolves; anything else
   * — lost, any store error, a transient one too — aborts the lease here and rejects with
   * `ExecutionLeaseLostError`: a hand-over, the tree goes on elsewhere once the lease expires.
   */
  renewNow(): Promise<void>;
  /** The automatic undo the step belongs to, by its name on the tree's fence row; none for a forward step. */
  readonly undoId?: string | undefined;
  /** The error a step throws when the external system refused its write (it saw `observedToken`). */
  fencedError(observedToken?: number): ExecutionError.Fenced;
}

/** How the view finds the frame of each read: the current one, open (`live-context.ts`). */
export type FrameOf = (field: string) => Frame;

const FIELD = "the lease fence";

/**
 * Where a context keeps its fence (#1317c, internal): not a member of `ExecutionContext` — domain
 * code gets no raw fence, it writes through `Idempotency` — but the framework's `effectKeyOf` and
 * the tests' fixtures read it with `fenceOf`.
 */
export const FENCE: unique symbol = Symbol("agboss.fence");

/** The fence of `context`'s current step (internal). */
export const fenceOf = (context: ExecutionContext): ExecutionFence =>
  (context as ExecutionContext & { readonly [FENCE]: ExecutionFence })[FENCE];

/** The frame's lease, held now; no lease, or one yielded meanwhile → why it is unavailable. */
function heldLeaseOf(frameOf: FrameOf, consumer: string, member: string): FrameLease {
  const field = `${FIELD}.${member}`;
  const { lease } = frameOf(field).execution;
  const read = { consumer, field };
  if (lease === undefined)
    throw ExecutionContextUnavailableError.noFence(
      read,
      "where no lease is held (a reply interpreter, a budget's maxSpend(), an eval judge, a tool called on its own)",
    );
  if (lease.isYielded || lease.token === undefined)
    throw ExecutionContextUnavailableError.noFence(
      read,
      "while its lease is yielded for remote children",
    );
  return lease;
}

/**
 * The live fence of `consumer`'s context: every member reads the current frame when it is used, so
 * a fence kept past its step (a destructured `fence` in a stray promise) refuses, never reads
 * another frame's lease.
 */
export const liveFenceOf = (frameOf: FrameOf, consumer: string): ExecutionFence =>
  fenceOver(
    (member) => heldLeaseOf(frameOf, consumer, member),
    () => frameOf(`${FIELD}.undoId`).execution.undoId,
  );

/** A fence whose every member reads the lease `leaseOf` gives at that moment. */
export function fenceOver(
  leaseOf: (member: string) => FrameLease,
  undoIdOf: () => string | undefined = () => undefined,
): ExecutionFence {
  const tokenOf = (held: FrameLease): number => held.token ?? 0;
  return Object.freeze({
    get scopeKey(): string {
      return leaseOf("scopeKey").scopeKey;
    },
    get tenantId(): string {
      return leaseOf("tenantId").tenantId;
    },
    get leaseExecutionId(): string {
      return leaseOf("leaseExecutionId").leaseExecutionId;
    },
    get token(): number {
      return tokenOf(leaseOf("token"));
    },
    get holderInstanceId(): string | undefined {
      return leaseOf("holderInstanceId").holderInstanceId;
    },
    get trustedUntil(): Date {
      return new Date(leaseOf("trustedUntil").trustedUntil);
    },
    get undoId(): string | undefined {
      return undoIdOf();
    },
    assertHeld(): void {
      leaseOf("assertHeld").assertHeld();
    },
    async renewNow(): Promise<void> {
      // a fence that cannot be read rejects, as a renewal that failed does
      await leaseOf("renewNow").renewNow();
    },
    fencedError(observedToken?: number): ExecutionError.Fenced {
      const held = leaseOf("fencedError");
      return new ExecutionError.Fenced({
        scopeKey: held.scopeKey,
        tenantId: held.tenantId,
        leaseExecutionId: held.leaseExecutionId,
        token: tokenOf(held),
        observedToken,
      });
    },
  });
}

/** The fence of an ancestor's context (#263): never — fence with the current context's lease. */
export function ancestorFenceRead(consumer: string): never {
  throw ExecutionContextUnavailableError.noFence(
    { consumer, field: FIELD },
    "of an ancestor execution: an ancestor of a child on any instance is rebuilt elsewhere and its lease may be yielded — read the fence of the current context",
  );
}
