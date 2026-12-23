import type { ExperimentRepository } from "../../infrastructure/experiment.repository.js";
import { pingOf, registerContract } from "./define.js";
import type { ContractTarget } from "./instance-context.js";
import {
  experimentPinCases,
  experimentPinReadCases,
  experimentSweepCases,
} from "./experiment-pins.cases.js";
import { experimentRecordCases, experimentReplaceCases } from "./experiment-records.cases.js";

/**
 * `ExperimentRepository` (#1665): an experiment is read back as it was written on any instance; `replace` is a
 * compare-and-set on its version, so of two writers of one version exactly one wins and the other reads the winner's
 * record; a sticky pin is written once — two instances routing one thread at once learn one variant — and a sweep removes
 * the experiments that expired and their pins.
 */
export function experimentContract(target: ContractTarget<ExperimentRepository>): void {
  registerContract(
    "experiment contract",
    target,
    [
      { title: "records", cases: experimentRecordCases() },
      { title: "compare-and-set", cases: experimentReplaceCases() },
      { title: "sticky pins", cases: experimentPinCases() },
      { title: "pins read back", cases: experimentPinReadCases() },
      { title: "sweep", cases: experimentSweepCases() },
    ],
    pingOf,
  );
}
