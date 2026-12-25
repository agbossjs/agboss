import { type RunnableConfig, RunnableLambda } from "../../../langchain-adapter/runnables.js";
import type { ExecutionObserverManager } from "../../../core/observer-manager.js";
import type { ErrorRecord } from "../../../core/error-record.js";
import type { FrameSpec } from "../../context/frame.js";
import type { LaunchItemsTruncatedEvent } from "../../observers/launch-items-truncated.js";
import { nodeEventOf } from "../../observers/execution-event.js";
import type { BranchStatus, BranchTicket, BranchVerdict, LaunchTicket } from "./records.js";

/**
 * What a launch tells the world (#273): one trace entry per branch when it ends — a child run of
 * the branch's task named by its copy id or item (`critic-agent#2`, `company-check-agent[3]`), with
 * its launch, copy number, item index and status — and, when a per-item launch dropped items, a
 * trace entry "launch items truncated" and the `onLaunchItemsTruncated` event. No DTO values.
 */

/** The trace entry of one ended branch. */
export interface BranchTrace {
  readonly launch: string;
  readonly nodeId: string;
  readonly copyNumber: number;
  readonly itemIndex?: number;
  readonly status: BranchStatus;
  /** A failed, skipped or cancelled branch's error: its code and message. */
  readonly error?: Pick<ErrorRecord, "code" | "message">;
  /** Under a quorum (#279): counted, rejected (and by which arbiters) or surplus. */
  readonly verdict?: BranchVerdict;
  readonly acceptedSequence?: number;
  readonly rejectedBy?: readonly string[];
}

/** What a quorum made of a branch's answer, as its trace entry shows it. */
interface BranchMark {
  readonly verdict: BranchVerdict;
  readonly acceptedSequence?: number;
  readonly rejectedBy?: readonly string[];
}

const traceEntry = RunnableLambda.from((trace: object) => trace);

async function traced(config: RunnableConfig | undefined, runName: string, trace: object) {
  const parent = config ?? {};
  await traceEntry.invoke(trace, {
    callbacks: parent.callbacks,
    tags: parent.tags,
    metadata: parent.metadata,
    runName,
    // Keep the trace report off an aborted ALS signal so a finished branch still captures its late write (#1852).
    signal: new AbortController().signal,
  });
}

/** `critic-agent#2` for a copy, `company-check-agent[3]` for an item. */
export const branchLabelOf = (ticket: BranchTicket): string =>
  ticket.itemIndex === undefined ? ticket.nodeId : `${ticket.nodeId}[${String(ticket.itemIndex)}]`;

/** The trace entry of a branch that ended. */
export function reportBranch(
  config: RunnableConfig | undefined,
  launch: string,
  ticket: BranchTicket,
  ended: {
    readonly status: BranchStatus;
    readonly error?: ErrorRecord;
    readonly mark?: BranchMark;
  },
): Promise<void> {
  const trace: BranchTrace = {
    launch,
    nodeId: ticket.nodeId,
    copyNumber: ticket.copyNumber,
    ...(ticket.itemIndex === undefined ? {} : { itemIndex: ticket.itemIndex }),
    status: ended.status,
    ...(ended.error === undefined
      ? {}
      : { error: { code: ended.error.code, message: ended.error.message } }),
    ...ended.mark,
  };
  return traced(config, branchLabelOf(ticket), trace);
}

/** Where a launch is reported from: the launching step's frame and the observers. */
export interface LaunchReportSite {
  readonly observer?: ExecutionObserverManager;
  readonly config?: RunnableConfig;
  readonly frame: FrameSpec;
}

const truncatedEvent = (
  frame: FrameSpec,
  ticket: LaunchTicket,
  takeFirst: number,
): LaunchItemsTruncatedEvent => ({
  ...nodeEventOf(frame),
  launch: ticket.launchId,
  items: ticket.items,
  takeFirst,
});

/** A per-item launch that took fewer items than its list had: the trace entry and the event. */
export async function reportTruncation(
  site: LaunchReportSite,
  ticket: LaunchTicket,
  takeFirst: number | undefined,
): Promise<void> {
  if (takeFirst === undefined || ticket.items <= takeFirst) return;
  const event = truncatedEvent(site.frame, ticket, takeFirst);
  const { launch, items } = event;
  await traced(site.config, "launch items truncated", { launch, items, takeFirst });
  await site.observer?.onLaunchItemsTruncated(event);
}
