import type { OutboundCallRecord } from "../infrastructure/outbound-call-record.js";
import { shownCallOf } from "../infrastructure/fenced-effect-key.js";
import { ownValuesHidden } from "../pii/known-records.js";
import { storedFieldMask } from "../pii/final-output-mask.js";
import { NO_OBSERVABILITY_MASK } from "../pii/observability-mask.js";
import { parsedJson } from "../pii/parsed-json.js";
import {
  contractDtosOf,
  HIDDEN_CALL,
  mayQuoteContract,
  type CallSide,
} from "../pii/record-dtos.js";
import {
  HIDDEN_ERROR_TEXT,
  hiddenByName,
  holdsNamed,
  recordNamesOf,
} from "../pii/sensitive-names.js";
import { treeDepsOf, type TreeDeps } from "./record-masks.js";

/**
 * What an operator's read and a kept record show of a call that left the system (#1763): its request and result with
 * every field named like a `sensitive` one of the calling workflow's DTOs — an A2A peer's contract, its tools' and its
 * contexts' among them — hidden, then masked by that workflow's observability policies. By name, not by class: the
 * project's code builds what a call sends and the policies rewrite it before it is stored, so it may be no DTO's value.
 * The text of a failed call's error is hidden whole where the request or the result holds such a field, where it names one
 * itself, or where the A2A agent's contract declares one: it may quote its value.
 */

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether the call is an accept of the A2A client of `call.target` (`callNameOf`). */
const isA2ACall = (call: OutboundCallRecord): boolean => {
  const name = `a2a.${call.target}`;
  return call.name === name || call.name.startsWith(`${name}.`);
};

/** Whether a contract `deps`' workflow knows names the agent an A2A call went to. */
const knowsAgent = ({ graph }: TreeDeps, call: OutboundCallRecord): boolean =>
  // Stryker disable next-line StringLiteral: equivalent: contractDtosOf returns undefined iff no peer contract matches call.target, regardless of side
  contractDtosOf(graph, call.target, "input") !== undefined;

/** `text`, the JSON of a list of parts or of a message that holds one, through `hide`; anything else is hidden whole. */
function hiddenParts(text: unknown, hide: (value: unknown) => unknown): unknown {
  const wire = typeof text === "string" ? parsedJson(text)?.value : undefined;
  const isMessage = Array.isArray(wire) || (isRecord(wire) && Array.isArray(wire.parts));
  return isMessage ? JSON.stringify(hide(wire)) : HIDDEN_CALL;
}

/** The member of an A2A call's stored request and result that holds a message as JSON text. */
const MESSAGE_OF: Readonly<Record<CallSide, string>> = { input: "parts", output: "message" };

/** `text`, one side of the call as stored, with its sensitive fields hidden as `deps`' workflow declares them. */
function hiddenText(
  deps: TreeDeps,
  call: OutboundCallRecord,
  side: CallSide,
  text: string,
): string {
  const mask = storedFieldMask(deps.pii);
  const hide = (value: unknown): unknown => hiddenByName(recordNamesOf(deps), value, mask);
  const parsed = parsedJson(text);
  // no JSON: a cut or foreign text, hidden whole when such a name is in it
  if (parsed === undefined) return String(hide(text));
  const { value } = parsed;
  const member = MESSAGE_OF[side];
  if (isA2ACall(call) && isRecord(value) && member in value) {
    const message = knowsAgent(deps, call) ? hiddenParts(value[member], hide) : HIDDEN_CALL;
    return JSON.stringify({ ...(hide({ ...value, [member]: null }) as object), [member]: message });
  }
  return JSON.stringify(hide(value));
}

/** Whether the text of `call`'s error may quote a field `deps`' workflow declares sensitive: one its request or result holds, or it names itself. */
const mayQuoteSensitive = (deps: TreeDeps, call: OutboundCallRecord): boolean =>
  (isA2ACall(call) && mayQuoteContract(deps.graph, call.target)) ||
  // Stryker disable next-line OptionalChaining: equivalent: only called from hiddenFailure after returning when failure is undefined
  holdsNamed(recordNamesOf(deps), [call.request, call.result, call.failure?.message]);

/** The error of a failed call: its text hidden whole when it may quote what `callers` declare sensitive. */
function hiddenFailure(
  callers: readonly TreeDeps[],
  call: OutboundCallRecord,
): Pick<OutboundCallRecord, "failure"> {
  const { failure } = call;
  if (failure === undefined) return {};
  const isHidden = failure.message !== "" && callers.some((deps) => mayQuoteSensitive(deps, call));
  return { failure: isHidden ? { ...failure, message: HIDDEN_ERROR_TEXT } : failure };
}

/**
 * The workflows a call may be one of: every one of `all` with the call's workflow name, each under the policies of
 * every way to it; every one for a name the application does not list any more (fail closed).
 */
function callersOf(all: readonly TreeDeps[], workflow: string): readonly TreeDeps[] {
  const named = all.filter((deps) => deps.config.name === workflow);
  return named.length === 0 ? all : named;
}

/** `call` with what its request, its result and its error's text hold of the sensitive fields hidden, as `callers` declare them. */
function hiddenBy(callers: readonly TreeDeps[], call: OutboundCallRecord): OutboundCallRecord {
  // an A2A call: by those whose contracts name its agent; by all when none does, which hides its message whole
  const known = callers.filter((deps) => knowsAgent(deps, call));
  const by = isA2ACall(call) && known.length > 0 ? known : callers;
  const held = [call.request, call.result];
  const hide = (side: CallSide, text: string): string =>
    by.reduce((shown, deps) => {
      const hideOwn = ownValuesHidden(deps, held);
      return String(hideOwn(hiddenText(deps, call, side, shown)));
    }, text);
  return {
    ...call,
    request: hide("input", call.request),
    ...(call.result === undefined ? {} : { result: hide("output", call.result) }),
    ...hiddenFailure(by, call),
  };
}

/**
 * How the calls of the workflows below `roots` are kept in a record: a business key by its handle, their sensitive
 * fields hidden. The record's own mask applies the policies next.
 */
export function keptCallOf(
  roots: readonly TreeDeps[],
): (record: OutboundCallRecord) => OutboundCallRecord {
  const all = roots.flatMap(treeDepsOf);
  return (record) => hiddenBy(callersOf(all, record.workflow), shownCallOf(record));
}

/** How an operator reads the calls of the workflows below `roots`: as a record keeps them, then masked by their policies. */
export function operatorCallOf(
  roots: readonly TreeDeps[],
): (record: OutboundCallRecord) => Promise<OutboundCallRecord> {
  const all = roots.flatMap(treeDepsOf);
  const kept = keptCallOf(roots);
  return async (record) => {
    const call = kept(record);
    const masks = callersOf(all, call.workflow).map(
      ({ pii }) => pii?.observability ?? NO_OBSERVABILITY_MASK,
    );
    const masked = async (text: string): Promise<string> => {
      let shown: unknown = text;
      for (const mask of masks) shown = await mask.traceData(shown);
      return String(shown);
    };
    const { result, failure } = call;
    return {
      ...call,
      request: await masked(call.request),
      ...(result === undefined ? {} : { result: await masked(result) }),
      ...(failure === undefined
        ? {}
        : { failure: { ...failure, message: await masked(failure.message) } }),
    };
  };
}
