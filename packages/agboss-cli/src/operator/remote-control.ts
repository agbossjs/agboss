import type {
  EraseOptions,
  EraseReport,
  HeldCommand,
  HeldSelection,
  ProvenanceEntry,
} from "@agboss/core";
import type { ControlApp } from "./control-app.js";
import { ApplicationRefusal } from "./remote-answer.js";
import type { RemoteCall, RemoteClient } from "./remote-client.js";
import { isChange, optionOf, outcomeUnknown, streamBroken } from "./remote-outcome.js";
import { kindLineOf, unbrokenLines } from "./remote-stream.js";
import { bodyOf, paramsOf } from "./remote-values.js";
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
const listingOf = (selection: HeldSelection & Scope): readonly string[] => [
  "holds",
  "list",
  ...SELECTORS.flatMap(([option, field]) => {
    const value = selection[field];
    return value === undefined ? [] : optionOf(option, value);
  }),
  ...(selection.allTenants === true ? ["--all-tenants"] : []),
];

function changeOfHeld(verb: "lift" | "cancel", command: HeldCommand & Scope): RemoteCall {
  const { actor, ...fields } = command;
  // a selection that names nothing is every held execution of the scope: the control plane takes that only when it is said
  const isAll = SELECTORS.every(([, field]) => fields[field] === undefined);
  return {
    method: "POST",
    path: `/holds/${verb}`,
    check: { command: listingOf(command) },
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
function dryRunOf(selection: Selection): readonly string[] {
  const { tenantId, ownerId, threadId, actorId } = selection;
  const narrowed =
    ownerId !== undefined
      ? ["owner", ...optionOf("owner", ownerId)]
      : threadId !== undefined
        ? ["thread", ...optionOf("thread", threadId)]
        : actorId !== undefined
          ? ["actor", "--actor", "<actor-id>"]
          : ["tenant"];
  return ["erase", ...narrowed, ...optionOf("tenant", tenantId), "--dry-run"];
}

const ERASE_REFUSALS: ReadonlySet<string> = new Set([
  "erasure.blocked-by-open-pauses",
  "erasure.no-anonymisation-key",
]);

function eraseCall(selection: Selection, options: EraseOptions): RemoteCall {
  const { undoDrainTimeout, provenanceManifest, ...given } = options;
  const isWhole = Object.keys(bodyOf(selection)).length === 1;
  return {
    method: "POST",
    path: "/erase",
    check: { command: dryRunOf(selection) },
    ownCodes: ERASE_REFUSALS,
    body: bodyOf({
      ...given,
      selection: bodyOf(selection),
      ...(isWhole ? { wholeTenant: true } : {}),
      undoDrainTimeoutMs: undoDrainTimeout,
      ...(provenanceManifest === undefined ? {} : { streamProvenance: true }),
    }),
  };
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
    else throw broken();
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
      check: { command: ["erase", "status"], id: jobId },
      ownCodes: new Set(["erasure.cannot-cancel"]),
    }),
});

export const remoteControlOf = (client: RemoteClient): ControlApp => ({
  ...holdCalls(client),
  ...eraseCalls(client),
  steer: (threadId, { actor, ...options }) =>
    client.call({
      method: "POST",
      path: `/threads/${encoded(threadId)}/steer`,
      check: { command: ["threads", "history"], id: threadId },
      expectedActor: actor,
      ownCodes: STEER_REFUSALS,
      body: bodyOf(options),
    }),
  exportLiveSnapshots: () => client.call({ method: "GET", path: "/snapshots" }),
  activateBuild: (request) =>
    client.call({
      method: "POST",
      path: "/snapshots/activate",
      check: { command: ["snapshots", "export"] },
      body: bodyOf(request),
    }),
  close: () => Promise.resolve(),
});
