import { StepError } from "../../src/core/error-families/step-errors.js";
import { LimitError } from "../../src/core/error-families/limit-errors.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { describe, expect, it } from "vitest";
import * as a2a from "../../src/a2a/index.js";
import * as cloud from "../../src/cloud/index.js";
import * as channelTransport from "../../src/channel-transport.js";
import * as cloud from "../../src/cloud/index.js";
import * as dto from "../../src/dto/index.js";
import * as evals from "../../src/eval/index.js";
import * as http from "../../src/http/index.js";
import * as root from "../../src/index.js";
import * as internal from "../../src/internal.js";
import * as mcp from "../../src/mcp/index.js";
import * as models from "../../src/models/index.js";
import * as rag from "../../src/rag/index.js";
import * as stores from "../../src/stores/index.js";
import * as testing from "../../src/testing/index.js";
import * as testingVitest from "../../src/testing/vitest.js";
import * as units from "../../src/units/index.js";

/** Every entry of package.json#exports (`./testing/setup` has no exports). */
const ENTRIES: Readonly<Record<string, object>> = {
  ".": root,
  "./dto": dto,
  "./units": units,
  "./models": models,
  "./testing": testing,
  "./testing/vitest": testingVitest,
  "./mcp": mcp,
  "./rag": rag,
  "./a2a": a2a,
  "./http": http,
  "./eval": evals,
  "./stores": stores,
  "./cloud": cloud,
  "./channel-transport": channelTransport,
  "./internal": internal,
};

/** The flow DSL before #272 (AC8): none of these is a name of any entry any more. */
const OLD_DSL = [
  "Self",
  "Return",
  "Skip",
  "End",
  "SELF_OPTION",
  "parallel",
  "from",
  "chain",
  "node",
  "nextParallel",
  "sequenceAgents",
  "bg",
  "background",
  "joinAny",
  "byPriority",
  "catchError",
  // the old DSL's export; since #339 `compensateWith` is an option of @Action, not a name of any entry
  "compensateWith",
  "onOutput",
  "cameFrom",
  "precededBy",
  "outcomes",
  "toChooseOne",
  "producedBy",
  "producedByAny",
  "producedByAll",
  "alsoTo",
  "WorkflowAction",
  "BatchParallelStrategy",
  "QuorumRouter",
  "QuorumStrategy",
  "QuorumManager",
  "LocalSagaStrategy",
];

describe("#272 AC8: the path grammar replaces the old flow DSL in every entry", () => {
  it("old DSL names are gone", () => {
    const found = Object.entries(ENTRIES).flatMap(([entry, exports]) =>
      OLD_DSL.filter((name) => name in exports).map((name) => `${entry} ${name}`),
    );

    expect(found).toEqual([]);
  });

  it("the root entry exports the path builder, the v2 decorators, the wrappers and the errors", () => {
    const expected = [
      "Action",
      "Agent",
      "DecidedBy",
      "ConfigError",
      "LimitError",
      "Router",
      "StepError",
      "Workflow",
      "WorkflowFinish",
      "WorkflowSettings",
      "WorkflowStart",
      "onAction",
      "onAgent",
      "listOf",
      "oneOf",
      "optional",
      "onRouter",
      "onStart",
      "toAction",
      "toAgent",
      "toFinish",
      "toRouter",
    ];

    expect(Object.keys(root)).toEqual(expect.arrayContaining(expected));
  });

  it("agboss/dto no longer re-exports the wrappers: the root entry is their one import path (#1288)", () => {
    for (const name of ["listOf", "oneOf", "optional", "historyOf"]) {
      expect(name in dto).toBe(false);
      expect(name in root).toBe(true);
    }
  });

  it("variant and isVariant are gone from every entry (F1, #1288)", () => {
    for (const name of ["variant", "isVariant"]) {
      expect(name in dto).toBe(false);
      expect(name in root).toBe(false);
    }
  });

  it("agboss/eval (#396) exports the suite's decorator and builders, the artifact's values, and the two calls that run a suite (#1328): nothing runs at import", () => {
    expect(Object.keys(evals).sort()).toEqual(
      [
        "CaseComparison",
        "ChaosFailure",
        "CheckStatus",
        "DEFAULT_RATCHET_NOISE_FLOOR",
        "DriftClassification",
        "EVAL_RUN_KIND",
        "EVAL_RUN_SCHEMA_VERSION",
        "EvalBudgetLimit",
        "EvalCascade",
        "EvalCheckKind",
        "EvalParetoMetric",
        "EvalRunMode",
        "EvalStopReason",
        "EvalSuite",
        "EvalTier",
        "FailureAttribution",
        "HoldoutStoreError",
        "JUDGE_GATE_TOLERANCES",
        "JudgeFixtureKind",
        "JudgeGateOutcome",
        "JudgeGateProfile",
        "ToolEvalMode",
        "VariantRelationKind",
        "answerPause",
        "compareEvalSuite",
        "createFilesystemHoldoutStore",
        "customRelation",
        "evalCase",
        "evaluateJudgeGate",
        "expectedFinish",
        "expectedRoute",
        "isPassExpected",
        "mustClarify",
        "passTime",
        "pastTurn",
        "rateOf",
        "readJudgeFixtures",
        "reassignPause",
        "replyToPause",
        "runEvalSuite",
        "runJudgeGate",
        "sameDecision",
        "sameRoute",
        "toolCall",
        "toolInvariant",
        "turn",
        "variant",
      ].sort(),
    );
  });

  it("no public entry gives a channel message's reference unmasked: only the channel transports' does (#1520)", () => {
    const giving = Object.entries(ENTRIES).filter(([, exports]) => "findChannelPauses" in exports);

    expect(giving.map(([entry]) => entry)).toEqual(["./channel-transport"]);
  });

  it("export the unit helpers", () => {
    expect(Object.keys(units).sort()).toEqual(
      [
        "Timeout",
        "Ttl",
        "bytes",
        "days",
        "gb",
        "hours",
        "isWorkingDuration",
        "kb",
        "kilobytes",
        "mb",
        "megabytes",
        "min",
        "minutes",
        "ms",
        "sec",
        "seconds",
        "tb",
        "usd",
        "workDays",
        "workHours",
        "workMin",
        "workingHours",
        "workingMinutes",
      ].sort(),
    );
  });
});
