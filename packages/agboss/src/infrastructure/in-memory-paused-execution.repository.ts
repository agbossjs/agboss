import { isRowOf } from "./in-memory-tree-probe.js";
import type { ProbedTree } from "./tree-data-probe.js";
import { anonymisingMap } from "../core/actors/actor-guard.js";
import type { ActorKeyring } from "./actor-keys.js";
import { PauseStatus } from "./pause-record.js";
import type {
  ActorAnonymisation,
  ActorKeyBound,
  ActorOpenPause,
  ActorPauseSource,
  AnonymisableStore,
  ErasableStore,
} from "./execution-erasure.js";
import { ErasureKind } from "./execution-erasure.js";
import { erasedPauses } from "./in-memory-pause-erase.js";
import { Injectable } from "../components/decorators.js";
import { InMemoryPauseStore } from "./in-memory-pause-store.js";
import { stepOf } from "./in-memory-step.js";
import { IN_MEMORY_DATABASE, type InMemoryDatabase } from "./in-memory-database.js";
import { dueActionsIn } from "./in-memory-demand.js";
import type { DemandQuery } from "./wake-demand.js";

/**
 * The built-in default: paused executions in memory — another application instance cannot resume
 * them, and they are lost on restart. Every operation is one synchronous step of the store behind
 * it (`in-memory-pause-store.ts`), so it is atomic.
 */
@Injectable({ deps: [IN_MEMORY_DATABASE] })
export class InMemoryPausedExecutionRepository
  extends InMemoryPauseStore
  implements AnonymisableStore, ActorPauseSource, ActorKeyBound
{
  constructor(database?: InMemoryDatabase) {
    super(database);
    if (database !== undefined)
      database.pauseRows = {
        pauses: () => this.pauses(),
        mailboxes: () => this.book.mailboxes(),
        hasOpen: ({ tenantId, rootExecutionId }) =>
          this.pauses().some(
            (pause) =>
              pause.tenantId === tenantId &&
              pause.rootExecutionId === rootExecutionId &&
              (pause.status === PauseStatus.Pending || pause.status === PauseStatus.Resolved),
          ),
      };
  }

  override countDueActions(now: Date, query: DemandQuery = {}): Promise<number> {
    return stepOf(() => {
      if (this.database === undefined)
        throw new Error("this pause store shares no in-memory database: it cannot count");
      return dueActionsIn(this.database, this.pauses(), now, query);
    });
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037): the pauses, their notices and the paused runs. */
  readonly eraseData: ErasableStore["eraseData"] = async (target) => {
    const done = await erasedPauses(target, {
      pauses: () => this.pauses(),
      book: this.book,
      runs: (tenantId, isIn) => this.erasedRuns(tenantId, isIn),
    });
    // a tenant's erasure takes the rewrites of its actors too (an owner's or a thread's leaves them: they still protect)
    if (target.scope.kind !== ErasureKind.Tenant) return done;
    return {
      ...done,
      erased: {
        ...done.erased,
        agboss_actor_rewrites: this.actors.forgetTenant(target.scope.tenantId),
      },
    };
  };

  /** Whether the store holds data of an ended tree (#1689): a pause of the tree, or a paused run of the tree or of the thread asked. */
  readonly holdsDataOf = (tree: ProbedTree): Promise<boolean> =>
    Promise.resolve(
      [
        ...this.pauses().map((pause) => ({
          tenantId: pause.tenantId,
          rootExecutionId: pause.rootExecutionId,
        })),
        ...this.pausedRunRows(),
      ].some((row) => isRowOf(row, tree)),
    );

  /** The key the write guard works under (#1471). */
  bindActorKeyring(keyring: ActorKeyring | undefined): void {
    this.actors.keyring = keyring;
  }

  /** The open pauses assigned to the actor (#1471): scanned, in memory nothing indexes them. */
  openPausesOf(tenantId: string, actorId: string): Promise<readonly ActorOpenPause[]> {
    return Promise.resolve(
      this.pauses().flatMap((pause) =>
        pause.tenantId === tenantId &&
        pause.status === PauseStatus.Pending &&
        (pause.assignees ?? []).includes(actorId)
          ? [{ pauseId: pause.pauseId, isSoleAssignee: new Set(pause.assignees).size === 1 }]
          : [],
      ),
    );
  }

  /** Replaces the actor in the pauses, their notices and the paused runs of the tenant (#1471): the rewrite recorded first. */
  anonymiseActor(request: ActorAnonymisation): Promise<Readonly<Record<string, number>>> {
    const { tenantId, actorId, keyring, rewrite } = request;
    this.actors.record(tenantId, keyring.rewritesOf(tenantId, actorId, rewrite));
    const map = anonymisingMap(keyring, tenantId, { id: actorId, ...rewrite });
    const book = this.book.anonymised({ tenantId, actorId }, map);
    return Promise.resolve({
      pauses: book.pauses,
      pause_notices: book.mailboxes,
      paused_executions: this.anonymisedRuns({ tenantId, actorId }, map),
    });
  }

  override ping(): Promise<void> {
    return Promise.resolve();
  }
}
