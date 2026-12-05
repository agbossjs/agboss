import type { Class } from "../../components/injection.js";
import type { ToolCallRecord } from "../../flow/runtime/tool-calls.js";
import type { Usd } from "../../units/index.js";
import type { ModelScript } from "../../testing/script-book.js";
import type { EvalCase } from "../suite/cases.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import type { EvalObserved } from "../suite/variant-relation.js";
import type { SpendMeter } from "./spend-meter.js";
import type { EvalReplay } from "../replay/session.js";
import type { EvalRunOptions } from "./run-suite.js";

/** What a test can script on the node's models before a run (the scripted models of `testAgent`). */
export interface NodeScripts {
  mockModel(component?: Class): ModelScript;
}

/** The seams of an isolated run: a test scripts the models; nothing else is replaced. */
export interface NodeRunSeams {
  readonly script?: (node: NodeScripts, written: EvalCase) => void;
}

/** What `runNodeSuite` takes beyond a workflow suite's options. */
export interface NodeRunOptions extends EvalRunOptions {
  /** Where the suite's file is: the model and tool cassettes are read from beside it. */
  readonly suiteDir?: string;
  /**
   * The digest of the node's source with its closure (#1466, `componentDigestsOf` of the CLI's analyzer):
   * the report's `configHash`. The core cannot read project sources, so the caller computes it; without
   * one the hash only names the kind and the node (a programmatic run, no source digest).
   */
  readonly componentDigest?: string;
  /** The seams of the run: a test scripts the node's models. */
  readonly seams?: NodeRunSeams;
}

/** What one suite of a node runs on. */
export interface NodeContext {
  readonly application: Class;
  readonly meta: EvalSuiteMeta;
  readonly baseDir: string;
  readonly seams: NodeRunSeams | undefined;
  readonly componentDigest: string | undefined;
  readonly meter?: SpendMeter;
  /** The worker the case runs on (`--concurrency`, #864); absent: the only one. */
  readonly workerId?: string;
  /** `--replay-unchanged` (#863): a whole run of a case may be satisfied from the replay cache. */
  readonly replay?: EvalReplay;
}

/** What one run of a node gave, before its checks. */
export interface NodeOutcome {
  readonly observed: EvalObserved;
  readonly toolCalls: readonly ToolCallRecord[];
  readonly answer: unknown;
  readonly spentUsd: Usd;
  readonly spentTokens: number;
}
