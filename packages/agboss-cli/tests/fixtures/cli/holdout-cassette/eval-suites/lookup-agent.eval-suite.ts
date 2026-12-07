import { EvalSuite, ToolEvalMode } from "@agboss/core/eval";
import { LookupAgent } from "@agboss/fixtures/evals.fixture.js";

// a suite of one node that names its cassettes (replay only): where a recording would land is what the hidden run watches
@EvalSuite({
  name: "lookup-agent-eval-suite",
  description: "The lookup agent alone, with cassettes named (#1468)",
  target: LookupAgent,
  toolEvalMode: ToolEvalMode.Cassette,
  toolCassette: "./tools/lookup.tool-cassette.json",
  modelCassette: { dir: "./models", mode: "replay" },
  cases: [],
})
export class LookupAgentCassetteEvalSuite {}
