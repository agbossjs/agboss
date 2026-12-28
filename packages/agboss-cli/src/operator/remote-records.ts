import { closeSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { SequencedExecutionEvent, StartExpectationStats } from "@agboss/core";
import { ApplicationRefusal } from "./remote-answer.js";
import type { RemoteCall, RemoteClient } from "./remote-client.js";
import { commandOf, streamBroken } from "./remote-outcome.js";
import { kindLineOf, unbrokenLines } from "./remote-stream.js";
import { bodyOf, paramsOf } from "./remote-values.js";

/** The kept executions of a control plane's application (#1626): exported to a file, summarised, and one of them followed. */

/** Which records are exported, as `POST /executions/export` takes them. */
export interface RemoteExportQuery {
  readonly tenantId?: string | undefined;
  readonly allTenants?: true | undefined;
  readonly since?: string | undefined;
  readonly until?: string | undefined;
  readonly includeRunning?: true | undefined;
}

/** Writes the records to `file`, one line each; how many. The file has its name once it is whole: a stream that broke leaves none. */
export async function exportedTo(
  client: RemoteClient,
  query: RemoteExportQuery,
  file: string,
): Promise<number> {
  const call: RemoteCall = {
    method: "POST",
    path: "/executions/export",
    isRead: true,
    body: bodyOf(query),
  };
  mkdirSync(dirname(file), { recursive: true });
  const partial = `${file}.${String(process.pid)}.partial`;
  // customers' records: a file of the user alone, made new — never one, or a link, that was already there
  rmSync(partial, { force: true });
  const handle = openSync(partial, "wx", 0o600);
  let count = 0;
  try {
    for await (const line of unbrokenLines(client, call, () => streamBroken())) {
      if (kindLineOf(line)?.kind !== "agboss.execution-record") throw streamBroken();
      writeSync(handle, `${line}\n`);
      count += 1;
    }
    renameSync(partial, file);
  } finally {
    closeSync(handle);
    rmSync(partial, { force: true });
  }
  return count;
}

/** The figures of the executions that ended on one instance, and which instance and period that is. */
export interface InstanceStats {
  readonly instanceId: string;
  /** Since when it runs: it remembers nothing from before. */
  readonly startedAt: string;
  readonly window: { readonly from: string; readonly to: string };
  readonly stats: readonly StartExpectationStats[];
}

/** The expected figures of each start, as the instance that answers remembers them: a load balancer's next answer may be another's. */
export const statsOf = (
  client: RemoteClient,
  query: Readonly<Record<string, string | number | boolean | undefined>>,
): Promise<InstanceStats> =>
  client.call({ method: "GET", path: "/executions/stats", query: paramsOf(query) });

/** The codes the watch words itself, before the stream opens and while it runs. */
const STREAM_REFUSALS: ReadonlySet<string> = new Set([
  "execution.erased",
  "execution.unknown-execution",
]);

interface Frame {
  readonly event: string;
  readonly data: string;
}

/** The server-sent events of the lines: a blank line ends one, a comment or a hint is none. One cut before its end is `broken`. */
async function* framesOf(lines: AsyncIterable<string>, broken: () => Error): AsyncGenerator<Frame> {
  // Stryker disable next-line StringLiteral: framesOf is private to watchedOf, which only tests frame.event === "error"
  let event = "";
  let data: string[] = [];
  for await (const line of lines) {
    if (line.startsWith("event: ")) event = line.slice(7);
    else if (line.startsWith("data: ")) data.push(line.slice(6));
    else if (line === "") {
      if (data.length > 0) yield { event, data: data.join("\n") };
      // Stryker disable next-line StringLiteral: framesOf is private to watchedOf, which only tests frame.event === "error"
      event = "";
      data = [];
    }
  }
  if (data.length > 0) throw broken();
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" &&
  // Stryker disable next-line ConditionalExpression: eventOf catches the TypeError when isEvent reads value.sequence on null
  value !== null;

/** The kinds an object has of itself: a name of its prototype is no event. */
const KIND = /^[a-z]+(?:-[a-z]+)*$/u;

/** Whether a frame's value is an event of an execution. */
const isEvent = (value: unknown): value is SequencedExecutionEvent =>
  isRecord(value) &&
  typeof value.sequence === "number" &&
  typeof value.at === "string" &&
  isRecord(value.event) &&
  typeof value.event.kind === "string" &&
  KIND.test(value.event.kind);

/** The event a frame carries; `undefined` for one that is none. */
function eventOf(text: string): SequencedExecutionEvent | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isEvent(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The refusal an `event: error` frame says, when it is one of the stream's own. */
function refusalIn(text: string): ApplicationRefusal | undefined {
  // prettier-ignore
  try {
    // Stryker disable next-line OptionalChaining: null.code throws inside try/catch, which returns undefined either way
    const code: unknown = (JSON.parse(text) as { code?: unknown } | null)?.code;
    return typeof code === "string" && STREAM_REFUSALS.has(code)
      ? new ApplicationRefusal(code, `the control plane ended the stream (${code})`)
      : undefined;
  }
  // Stryker disable next-line BlockStatement: an empty catch block returns undefined, the same as return undefined
  catch {
    return undefined;
  }
}

/** The events of one execution after `afterSequence`, until it ends or `signal` stops the reading. */
export async function* watchedOf(
  client: RemoteClient,
  executionId: string,
  options: {
    readonly tenantId?: string;
    readonly afterSequence?: number;
    readonly signal: AbortSignal;
  },
): AsyncGenerator<SequencedExecutionEvent> {
  const { tenantId, signal } = options;
  let last = options.afterSequence;
  const broken = (): Error => {
    const options = [["after", last === undefined ? undefined : String(last)]] as const;
    const words = { command: "executions watch", options, id: executionId };
    return streamBroken(commandOf(client.target, words, tenantId));
  };
  const call: RemoteCall = {
    method: "GET",
    path: `/executions/${encodeURIComponent(executionId)}/stream`,
    ownCodes: STREAM_REFUSALS,
    query: { tenantId, afterSequence: last },
  };
  try {
    for await (const frame of framesOf(unbrokenLines(client, call, broken, signal), broken)) {
      const event = frame.event === "error" ? undefined : eventOf(frame.data);
      if (event === undefined) throw refusalIn(frame.data) ?? broken();
      last = event.sequence;
      yield event;
    }
  } catch (error) {
    // the user stopped the watch (Ctrl-C): that is its end, not a failure
    if (!signal.aborted) throw error;
  }
}
