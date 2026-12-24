/**
 * #1759: a project's own stores and logger, each over the project's own client that says `writes-db`, and an
 * `idempotent` action whose framework calls end in them.
 */
import { Application } from "../../../src/application/application.js";
import type { Class, Provider } from "../../../src/components/injection.js";
import {
  Action,
  ApplicationContext,
  Decision,
  DecisionModel,
  Files,
  Idempotency,
  Injectable,
  Logger,
  StepLogger,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type LogEntry,
} from "../../../src/index.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../src/dto/index.js";
import { Clock, StoreClock } from "../../../src/infrastructure/clock.js";
import { CostLedgerRepository, InMemoryCostLedgerRepository } from "../../../src/infrastructure/cost-ledger.repository.js";
import {
  ExecutionLeaseRepository,
  InMemoryExecutionLeaseRepository,
} from "../../../src/infrastructure/execution-lease.repository.js";
import { InMemoryFileRepository } from "../../../src/infrastructure/in-memory-file.repository.js";
import {
  IN_MEMORY_DATABASE,
  type InMemoryDatabase,
} from "../../../src/infrastructure/in-memory-database.js";
import type { EffectKey } from "../../../src/infrastructure/effect-key.js";
import type {
  FencedEffectWork,
  IdempotencyRunOutcome,
} from "../../../src/infrastructure/fenced-effect.repository.js";
import { InMemoryFencedEffectRepository } from "../../../src/infrastructure/in-memory-fenced-effect.repository.js";
import { InMemoryOutboundCallRepository } from "../../../src/infrastructure/in-memory-outbound-call.repository.js";
import { InMemoryRateLimitRepository } from "../../../src/infrastructure/rate-limit.repository.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";

/** What reached the project's clients, in order; what the action does; whether a renewal of the lease is counted. */
export const seen: {
  writes: string[];
  act: (action: BoundaryAction) => Promise<unknown>;
  isLeaseWatched: boolean;
} = { writes: [], act: () => Promise.resolve(), isLeaseWatched: false };

/** The project's own database client: it says honestly that it writes. */
@Injectable({ effect: "writes-db" })
export class Db {
  query(text: string): void {
    seen.writes.push(`db ${text}`);
  }
}

@Injectable({ effect: "writes-external" })
export class Mail {
  send(text: string): string {
    seen.writes.push(`mail ${text}`);
    return text;
  }
}

@Injectable({ deps: [StoreClock, IN_MEMORY_DATABASE, ExecutionLeaseRepository, Db] })
export class OwnFencedEffects extends InMemoryFencedEffectRepository {
  constructor(
    clock: StoreClock,
    database: InMemoryDatabase,
    leases: ExecutionLeaseRepository,
    private readonly db: Db,
  ) {
    super(clock, database, leases);
  }

  override runOnce<TResult>(
    key: EffectKey,
    work: FencedEffectWork<TResult>,
  ): Promise<IdempotencyRunOutcome<TResult>> {
    this.db.query("runOnce");
    return super.runOnce(key, work);
  }
}

@Injectable({ deps: [StoreClock, IN_MEMORY_DATABASE, ExecutionLeaseRepository, Db] })
export class OwnOutboundCalls extends InMemoryOutboundCallRepository {
  constructor(
    clock: StoreClock,
    database: InMemoryDatabase,
    leases: ExecutionLeaseRepository,
    private readonly db: Db,
  ) {
    super(clock, database, leases);
  }

  override saveIfAbsent(
    ...call: Parameters<InMemoryOutboundCallRepository["saveIfAbsent"]>
  ): Promise<boolean> {
    this.db.query("saveIfAbsent");
    return super.saveIfAbsent(...call);
  }
}

@Injectable({ deps: [StoreClock, ApplicationContext, IN_MEMORY_DATABASE, Db] })
export class OwnLeases extends InMemoryExecutionLeaseRepository {
  constructor(
    clock: StoreClock,
    application: ApplicationContext,
    database: InMemoryDatabase,
    private readonly db: Db,
  ) {
    super(clock, application, database);
  }

  override renew(
    ...call: Parameters<InMemoryExecutionLeaseRepository["renew"]>
  ): ReturnType<InMemoryExecutionLeaseRepository["renew"]> {
    if (seen.isLeaseWatched) this.db.query("renew");
    return super.renew(...call);
  }
}

@Injectable({ deps: [IN_MEMORY_DATABASE, Db] })
export class OwnFiles extends InMemoryFileRepository {
  constructor(
    database: InMemoryDatabase,
    private readonly db: Db,
  ) {
    super(database);
  }

  override save(...call: Parameters<InMemoryFileRepository["save"]>): Promise<void> {
    this.db.query("save");
    return super.save(...call);
  }
}

@Injectable({ deps: [Db] })
export class OwnLedger extends InMemoryCostLedgerRepository {
  constructor(private readonly db: Db) {
    super();
  }

  override saveAll(
    ...call: Parameters<InMemoryCostLedgerRepository["saveAll"]>
  ): ReturnType<InMemoryCostLedgerRepository["saveAll"]> {
    this.db.query("saveAll");
    return super.saveAll(...call);
  }
}

/** A slot store whose every write goes through the client. */
@Injectable({ deps: [Clock, ApplicationContext, IN_MEMORY_DATABASE, Db] })
export class OwnRateLimits extends InMemoryRateLimitRepository {
  constructor(
    clock: Clock,
    application: ApplicationContext,
    database: InMemoryDatabase,
    private readonly db: Db,
  ) {
    super(clock, application, database);
  }

  override acquire(
    ...call: Parameters<InMemoryRateLimitRepository["acquire"]>
  ): ReturnType<InMemoryRateLimitRepository["acquire"]> {
    this.db.query("acquire");
    return super.acquire(...call);
  }

  override release(
    ...call: Parameters<InMemoryRateLimitRepository["release"]>
  ): ReturnType<InMemoryRateLimitRepository["release"]> {
    this.db.query("release");
    return super.release(...call);
  }

  override addToWindow(
    ...call: Parameters<InMemoryRateLimitRepository["addToWindow"]>
  ): ReturnType<InMemoryRateLimitRepository["addToWindow"]> {
    this.db.query("addToWindow");
    return super.addToWindow(...call);
  }
}

/** A service that writes through the ledger it was given. */
@Injectable({ deps: [CostLedgerRepository] })
export class LedgerWriter {
  constructor(private readonly ledger: CostLedgerRepository) {}

  write(): Promise<void> {
    return this.ledger.saveAll([], []);
  }
}

@Injectable({ deps: [Db] })
export class OwnLogger extends Logger {
  constructor(private readonly db: Db) {
    super();
  }

  write(entry: LogEntry): void {
    this.db.query(`log ${entry.code}`);
  }
}

const PARTS = {
  timeout: seconds(5),
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
};

@Action({
  name: "boundary-action",
  description: "Calls what the test says",
  effect: "idempotent",
  ...PARTS,
  deps: [Idempotency, Db, Mail, StepLogger, Files],
})
export class BoundaryAction {
  constructor(
    readonly idempotency: Idempotency,
    readonly db: Db,
    readonly mail: Mail,
    readonly log: StepLogger,
    readonly files: Files,
  ) {}

  async execute(): Promise<WorkflowFinishTextDto> {
    await seen.act(this);
    return { text: "done" };
  }
}

/** The same action, `at-least-once`: nothing guards it, and a dry run answers its writes. */
@Action({
  name: "loose-boundary-action",
  description: "Calls what the test says",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  ...PARTS,
  deps: [Idempotency, Db, Mail, StepLogger, Files],
})
export class LooseBoundaryAction extends BoundaryAction {}

/** Asks a decision model once, and notes what its spend wrote by then. */
@Action({
  name: "deciding-boundary-action",
  description: "Asks a decision model",
  effect: "idempotent",
  ...PARTS,
  deps: [Idempotency, DecisionModel],
})
class DecidingBoundaryAction {
  constructor(
    readonly idempotency: Idempotency,
    private readonly decisions: DecisionModel,
  ) {}

  async execute(): Promise<WorkflowFinishTextDto> {
    await this.decisions.decide({
      state: "an answer",
      questions: { fine: Decision.boolean("Is it fine?") },
    });
    seen.writes.push("answered");
    return { text: "done" };
  }
}

const START = { description: "A message", input: WorkflowStartTextDto } as const;

@WorkflowStart({ name: "boundary-workflow-start", ...START })
export class BoundaryStart {}
@WorkflowStart({ name: "loose-workflow-start", ...START })
export class LooseBoundaryStart {}
@WorkflowStart({ name: "deciding-workflow-start", ...START })
export class DecidingBoundaryStart {}
@WorkflowFinish({
  name: "boundary-workflow-finish",
  description: "Done",
  output: WorkflowFinishTextDto,
})
class BoundaryFinish {}

@Workflow({
  name: "boundary-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { actions: { timeout: seconds(30) } },
  flow: [
    onStart(BoundaryStart)
      .toAction(BoundaryAction)
      .toFinish(BoundaryFinish),
    onStart(LooseBoundaryStart)
      .toAction(LooseBoundaryAction)
      .toFinish(BoundaryFinish),
    onStart(DecidingBoundaryStart)
      .toAction(DecidingBoundaryAction)
      .toFinish(BoundaryFinish),
  ],
})
class BoundaryWorkflow {}

/** An application over the project's own `providers`. */
export function boundaryApplication(...providers: readonly Provider[]): Class {
  @Application({
    name: "boundary-application",
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [BoundaryWorkflow],
    services: [Db, Mail],
    providers,
    budgets: TEST_BUDGETS,
  })
  class BoundaryApplication {}
  return BoundaryApplication;
}
