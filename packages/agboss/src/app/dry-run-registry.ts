import { SimulationError } from "../core/error-families/simulation-errors.js";
import { currentShadowRun, notComparedAs } from "../experiments/shadow-run.js";
import { currentDryRunScope } from "./dry-run-scope.js";

/**
 * Every place where a run can leave the process or write a durable row, and what a dry run does
 * there (#1620, ADR-0046). A dry run fails closed: a seam is either `intercepted` (an answer is
 * made, nothing is called), `refused` (the run stops with `SimulationError.Refused`) or `live`
 * (a read: it never changes anything). A live write seam has no place on this list, and a new
 * seam is added here with its handling — `tests/app/dry-run-seams.test.ts` fails otherwise.
 */
export const DRY_RUN_SEAMS = {
  /** `@Tool` — `mocks`, `simulate()`, the effect guard, a synthesized output. */
  tool: "intercepted",
  /** `@Action` — the same four tiers. */
  action: "intercepted",
  /** `Idempotency.runOnce`, `sendOnce`, `fenced` — recorded and answered, the callbacks never run. */
  "idempotency.run-once": "intercepted",
  "idempotency.send-once": "intercepted",
  "idempotency.fenced": "intercepted",
  /** A writing service, port, `@McpServer` tool or `@A2AAgent` call in a step with no `Idempotency` around it. */
  "service.write": "intercepted",
  /**
   * An MCP facade tool an agent calls (#1708): answered by `mocks.mcp`, else by a value of the tool's `outputSchema`
   * (a facade carries no effect class, so a read and a write alike; the server's `tools/call` is never made), else —
   * no schema, `onUnstubbedWrite: "fail"` — refused.
   */
  "mcp.call": "intercepted",
  /** A typed `A2AClient.execute` of a peer that can write (#1708): `mocks.a2a`, else a value of `contract.output`, else refused. */
  "a2a.call": "intercepted",
  /** The `send` of a pause's channel — answered by the pause policy, never called. */
  "channel.send": "intercepted",
  /** The `poll` of a channel, a channel's notices (`onPause*`). */
  "channel.poll": "refused",
  "channel.notice": "refused",
  /** A service of the project that says nothing of its effect: it may write where nothing sees it, so a dry run never calls it. */
  "service.undeclared": "refused",
  /** `@Rag` writes (`index`, `deleteScope`). */
  "rag.write": "refused",
  /** The application's own stores — in-memory overlays for the run, read-through where it reads. */
  store: "intercepted",
  /** `"reads"` services, `@Rag.retrieve`, models: live, metered by the ledger and the `@Budget`s. */
  read: "live",
} as const;

/** A seam of the registry. */
export type DryRunSeam = keyof typeof DRY_RUN_SEAMS;

/** What a dry run does at a seam. */
export type DryRunHandling = (typeof DRY_RUN_SEAMS)[DryRunSeam];

/** What a caller does about a refusal at a seam, when the seam itself says no more (a seam's own call says more). */
const ADVICE: Readonly<Partial<Record<DryRunSeam, string>>> = {
  "mcp.call": 'answer it with mocks.mcp["<server>__<tool>"]',
  "service.write":
    'answer the step with mocks.tools["<step>"] / mocks.actions["<step>"], or give it a simulate()',
  "service.undeclared":
    'declare the service\'s effect: @Injectable({ effect: "reads" | "writes-db" | "writes-external" | "writes-idempotent" })',
  "channel.poll":
    "nothing to add: a pause of a dry run waits in memory, its channel is never polled",
  "channel.notice":
    "nothing to add: a pause of a dry run waits in memory, its channel is never told",
  "rag.write": "nothing to add: a dry run never writes a knowledge base, index it in a live run",
};

/** Stops the run at `seam`: nothing was called or written; `advice` says what to add to fix it (the seam's own, else the usual). */
export function refuseSeam(seam: DryRunSeam, advice: string | undefined = ADVICE[seam]): never {
  const shadow = currentShadowRun();
  // control made this call: a shadow refused it is no failure of its variant (#1665)
  if (shadow !== undefined) notComparedAs(shadow, "refused");
  throw new SimulationError.Refused({
    message: `dry run: ${seam} is not answered by a dry run yet — the run is refused, nothing was called or written${advice === undefined ? "" : `; ${advice}`}`,
    seam,
  });
}

/**
 * The hook of a seam that must never run live, placed where the live call is made: inside a dry
 * run it refuses the run (`SimulationError.Refused`) before anything is called; outside one it does nothing.
 */
export function liveSeam(seam: DryRunSeam, advice?: string): void {
  if (currentDryRunScope() === undefined || DRY_RUN_SEAMS[seam] === "live") return;
  refuseSeam(seam, advice);
}
