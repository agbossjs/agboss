import type {
  EraseOptions,
  EraseReport,
  HeldCommand,
  HeldSelection,
  ProvenanceEntry,
} from "@agboss/core";
import type { ControlApp } from "./control-app.js";
import { ApplicationRefusal, failureOf, openErasureOf } from "./remote-answer.js";
import type { CommandWords, RemoteCall, RemoteClient } from "./remote-client.js";
import { isChange, outcomeUnknown, streamBroken } from "./remote-outcome.js";
import { kindLineOf, unbrokenLines, type KindLine } from "./remote-stream.js";
import { bodyOf, paramsOf } from "./remote-values.js";
import { scheduleCalls } from "./remote-schedules.js";
import { STEER_REFUSALS } from "./refusals.js";

/** The held executions, the steering, the erasures and the snapshots of the application behind a control plane (#1626). */

const encoded = encodeURIComponent;

interface Scope {
  readonly tenantId?: string | undefined;
  readonly allTenants?: boolean | undefined;
}

/** The options that select held executions, as `agboss holds list` takes them. */
const SELECTORS = [
  ["execution", "executionId"],
  ["thread", "threadId"],
  ["reason", "reason"],
  ["build", "heldByBuildId"],
] as const satisfies readonly (readonly [string, keyof HeldSelection])[];

/** The words of the listing that shows what a change of this selection left. */
const listingOf = (selection: HeldSelection & Scope): CommandWords => ({
  command: "holds list",
  options: [
    ...SELECTORS.map(([option, field]) => [option, selection[field]] as const),
    ["all-tenants", selection.allTenants],
  ],
});

function changeOfHeld(verb: "lift" | "cancel", command: HeldCommand & Scope): RemoteCall {
  const { actor, ...fields } = command;
  // a selection that names nothing is every held execution of the scope: the control plane takes that only when it is said
  const isAll = SELECTORS.every(([, field]) => fields[field] === undefined);
  return {
    method: "POST",
    path: `/holds/${verb}`,
    check: listingOf(command),
    expectedActor: actor,
    // the operator is the token's: an owner the local call takes is no field of the route
    body: bodyOf({ ...fields, ownerId: undefined, ...(isAll ? { all: true } : {}) }),
  };
}

const holdCalls = (
  client: RemoteClient,
): Pick<ControlApp, "listHeld" | "liftHold" | "cancelHeld"> => ({
  listHeld: (query) => client.call({ method: "GET", path: "/holds", query: paramsOf(query ?? {}) }),
  liftHold: (command) => client.call(changeOfHeld("lift", command ?? {})),
  cancelHeld: (command) => client.call(changeOfHeld("cancel", command ?? {})),
});

type Selection = Readonly<Record<"tenantId", string>> &
  Readonly<Partial<Record<"ownerId" | "threadId" | "actorId", string>>>;

/** The words of the dry run that shows what is left of a selection; an actor's id is never one of them. */
function dryRunOf({ tenantId, ownerId, threadId, actorId }: Selection): CommandWords {
  const scope = [
    ["tenant", tenantId],
    ["dry-run", true],
  ] as const;
  if (ownerId !== undefined)
    return { command: "erase owner", options: [["owner", ownerId], ...scope] };
  if (threadId !== undefined)
    return { command: "erase thread", options: [["thread", threadId], ...scope] };
  return actorId === undefined
    ? { command: "erase tenant", options: scope }
    : { command: "erase actor", options: [["actor", "<actor-id>"], ...scope] };
}

const ERASE_REFUSALS: ReadonlySet<string> = new Set([
  "erasure.abandon-not-kept",
  "erasure.blocked-by-open-pauses",
  "erasure.no-anonymisation-key",
  "erasure.trees-failed",
]);
/** The one that leaves its request open, with some executions done. */
const ERASE_OPEN: ReadonlySet<string> = new Set(["erasure.trees-failed"]);

function eraseCall(selection: Selection, options: EraseOptions): RemoteCall {
  const { undoDrainTimeout, provenanceManifest, ...given } = options;
  const isWhole = Object.keys(bodyOf(selection)).length === 1;
  return {
    method: "POST",
    path: "/erase",
    check: dryRunOf(selection),
    ownCodes: ERASE_REFUSALS,
    openCodes: ERASE_OPEN,
    body: bodyOf({
      ...given,
      selection: bodyOf(selection),
      ...(isWhole ? { wholeTenant: true } : {}),
      undoDrainTimeoutMs: undoDrainTimeout,
      ...(provenanceManifest === undefined ? {} : { streamProvenance: true }),
    }),
  };
}

/** The failure a stream ended with, when its last line names the request it left open; none leaves the outcome unknown. */
function namedFailureOf(call: RemoteCall, line: KindLine | undefined): Error | undefined {
  if (line?.kind !== "error") return undefined;
  const { code, mayHaveRun } = line;
  const known = mayHaveRun === true ? call.openCodes : call.ownCodes;
  // Stryker disable next-line OptionalChaining: equivalent: namedFailureOf is only called with eraseCall, which always sets ownCodes and openCodes
  if (typeof code !== "string" || known?.has(code) !== true) return undefined;
  const envelope = { ok: false, error: { ...line, code, mayHaveRun: mayHaveRun === true } };
  return openErasureOf(envelope).jobId === undefined ? undefined : failureOf(200, envelope, call);
}

/** An erasure whose trees and threads are streamed before its report: each goes to `sink` as it comes. */
async function erasedWithManifest(
  client: RemoteClient,
  call: RemoteCall,
  sink: NonNullable<EraseOptions["provenanceManifest"]>,
): Promise<EraseReport> {
  const broken = (): Error =>
    isChange(call) ? outcomeUnknown(client.target, call) : streamBroken();
  let report: unknown;
  for await (const text of unbrokenLines(client, call, broken)) {
    const line = kindLineOf(text);
    if (line?.kind === "provenance")
      await sink({
        kind: line.entryKind,
        tenantId: line.tenantId,
        id: line.id,
      } as ProvenanceEntry);
    else if (line?.kind === "report") report = line.report;
    else throw namedFailureOf(call, line) ?? broken();
  }
  if (report === undefined) throw broken();
  return report as EraseReport;
}

const UNKNOWN_JOB = "erase.unknown-job";

const eraseCalls = (
  client: RemoteClient,
): Pick<ControlApp, "eraseData" | "erasureStatus" | "cancelErasure"> => ({
  eraseData: (selection, options = {}) => {
    const call = eraseCall(selection as Selection, options);
    const { provenanceManifest } = options;
    return provenanceManifest === undefined
      ? client.call(call)
      : erasedWithManifest(client, call, provenanceManifest);
  },
  erasureStatus: async (jobId) => {
    try {
      return await client.call({
        method: "GET",
        path: `/erase/${encoded(jobId)}`,
        ownCodes: new Set([UNKNOWN_JOB]),
      });
    } catch (error) {
      if (error instanceof ApplicationRefusal) return undefined;
      throw error;
    }
  },
  cancelErasure: (jobId) =>
    client.call({
      method: "POST",
      path: `/erase/${encoded(jobId)}/cancel`,
      check: { command: "erase status", id: jobId },
      ownCodes: new Set(["erasure.cannot-cancel"]),
    }),
});

export const remoteControlOf = (client: RemoteClient): ControlApp => ({
  ...holdCalls(client),
  ...eraseCalls(client),
  ...scheduleCalls(client),
  steer: (threadId, { actor, ...options }) =>
    client.call({
      method: "POST",
      path: `/threads/${encoded(threadId)}/steer`,
      check: { command: "threads history", id: threadId },
      expectedActor: actor,
      ownCodes: STEER_REFUSALS,
      body: bodyOf(options),
    }),
  exportLiveSnapshots: () => client.call({ method: "GET", path: "/snapshots" }),
  activateBuild: (request) =>
    client.call({
      method: "POST",
      path: "/snapshots/activate",
      check: { command: "snapshots export" },
      body: bodyOf(request),
    }),
  close: () => Promise.resolve(),
});
