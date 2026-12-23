import { Workflow } from "../../../../src/flow/decorators/workflow.js";
import { onStart } from "../../../helpers/flow.js";
import { ProbeWorkflowFinish, ProbeWorkflowStart } from "../parts.js";
import { Ttl } from "../../../../src/index.js";
import { days } from "../../../../src/units/index.js";

/** #497: a workflow whose application file next to it loads in the test's graph. */
@Workflow({
  name: "found-probe-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [onStart(ProbeWorkflowStart)
    .toFinish(ProbeWorkflowFinish)],
})
export class FoundProbeWorkflow {}
