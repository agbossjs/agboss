import {
  Action,
  ExternalTask,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  listOf,
} from "../../src/index.js";
import { Application } from "../../src/application/application.js";
import type { Class } from "../../src/components/injection.js";
import type { DtoClass } from "../../src/dto/types.js";
import { Bool, Text } from "../../src/dto/index.js";
import { PauseRespondent } from "../../src/pause/respondent.js";
import { days, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart, toExternalTask } from "../helpers/flow.js";
import {
  SharedCheckpointSaver,
  SharedExecutionRecordRepository,
  SharedPausedExecutionRepository,
} from "../helpers/shared-infrastructure.js";

/**
 * Builds of a contract that two people sign side by side, and a third countersigns (#1614). The builds of a test differ in what that
 * third person reads: once it is written, a build of another shape may not continue the execution; before, it may.
 */

class ContractDto {
  @Text({ prompt: "the contract" })
  title!: string;
}

class SignatureDto {
  @Bool({ prompt: "signed" })
  signed!: boolean;
}

class NotedSignatureDto {
  @Bool({ prompt: "signed" })
  signed!: boolean;
  @Text({ prompt: "a note", optional: true })
  note?: string;
}
Object.defineProperty(NotedSignatureDto, "name", { value: SignatureDto.name });

class BoundDto {
  @Text({ prompt: "the bound contract" })
  title!: string;
}

class ShortBoundDto {
  @Text({ prompt: "the bound contract", maxLength: 50 })
  title!: string;
}
// a DTO is known by its class name: both builds call it one thing
Object.defineProperty(ShortBoundDto, "name", { value: BoundDto.name });

export interface ContractBuild {
  readonly app: Class;
  readonly Start: Class;
}

const task = {
  description: "A person signs the contract",
  input: ContractDto,
  respondent: PauseRespondent.Owner,
  timeout: days(1),
} as const;

export function buildContract({ isShort = false, isNoted = false } = {}): ContractBuild {
  const Signature: DtoClass = isNoted ? NotedSignatureDto : SignatureDto;
  const Bound: DtoClass = isShort ? ShortBoundDto : BoundDto;

  @WorkflowStart({ name: "contract-workflow-start", description: "A contract", input: ContractDto })
  class ContractStart {}

  @ExternalTask({ ...task, name: "buyer-signs-external-task", output: Signature })
  class BuyerSigns {}

  @ExternalTask({ ...task, name: "seller-signs-external-task", output: Signature })
  class SellerSigns {}

  @Action({
    name: "bind-contract-action",
    description: "Binds the signed contract",
    timeout: seconds(30),
    effect: "read-only",
    input: { signatures: listOf(Signature) },
    output: Bound,
  })
  class BindAction {
    execute(): Promise<BoundDto> {
      return Promise.resolve({ title: "bound" });
    }
  }

  @ExternalTask({ ...task, name: "countersign-external-task", input: Bound, output: Signature })
  class Countersigns {}

  @WorkflowFinish({
    name: "contract-workflow-finish",
    description: "Countersigned",
    output: Signature,
  })
  class ContractFinish {}

  @Workflow({
    defaults: { models: { maxTokens: 1000 } },
    name: "contract-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [
      onStart(ContractStart)
        .inParallel([toExternalTask(BuyerSigns), toExternalTask(SellerSigns)])
        .join()
        .toAction(BindAction)
        .toExternalTask(Countersigns)
        .toFinish(ContractFinish),
    ],
  })
  class ContractWorkflow {}

  @Application({
    name: "contract-application",
    version: "1.0.0",
    workflows: [ContractWorkflow],
    budgets: TEST_BUDGETS,
    providers: [
      SharedCheckpointSaver,
      SharedPausedExecutionRepository,
      SharedExecutionRecordRepository,
    ],
  })
  class ContractApplication {}
  return { app: ContractApplication, Start: ContractStart };
}
