import type { TurnStore } from "../turns/index.js";
import type { ActorKeyring } from "./actor-keys.js";
import type { ActorAnonymisation } from "./execution-erasure.js";
import { ExecutionRecordRepository } from "./execution-record-contract.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import { anonymisedTurns, boundTurnKeyring } from "./turn-store-actors.js";

/**
 * The records kept in a Turn store, as far as they name actors (#1471): the key the Turn tables' write guard works under,
 * and the anonymisation of the pause answers and the thread status history. `memory` is the in-memory database whose
 * status history is the store's own, when it has one.
 */
export abstract class ActorTurnRecords extends ExecutionRecordRepository {
  protected abstract readonly store: Pick<TurnStore, "onDatabase">;

  constructor(private readonly memory?: InMemoryDatabase) {
    super();
  }

  /** The key the write guard of the Turn tables works under. */
  bindActorKeyring(keyring: ActorKeyring | undefined): void {
    boundTurnKeyring(this.store, keyring, this.memory);
  }

  /** Replaces the actor in the pause answers and the thread status history. */
  anonymiseActor(request: ActorAnonymisation): Promise<Readonly<Record<string, number>>> {
    return anonymisedTurns(this.store, request, this.memory);
  }
}
