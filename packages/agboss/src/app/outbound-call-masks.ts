import { FileDto } from "../dto/standard/file.js";
import { maskedDtoValue, type FieldMask } from "../dto/redact.js";
import type { OutboundCallRecord } from "../infrastructure/outbound-call-record.js";
import { shownCallOf } from "../infrastructure/fenced-effect-key.js";
import { maskedSensitiveValue, storedFieldMask } from "../pii/final-output-mask.js";
import { NO_OBSERVABILITY_MASK } from "../pii/observability-mask.js";
import { parsedJson } from "../pii/parsed-json.js";
import { callDtosOf, ownDtosOf, recordDtosOf, type CallSide } from "../pii/record-dtos.js";
import { treeDepsOf, type TreeDeps } from "./record-masks.js";

/**
 * What an operator's read and a kept record show of a call that left the system (#1763): its request and result with
 * the `sensitive` fields of the calling workflow's DTOs — an A2A peer's contract among them — hidden, then masked by
 * that workflow's observability policies. The store seals both texts; what leaves the framework is masked, since the
 * intent's own mask knows the policies only, not the fields.
 */

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What a kept call shows in place of a message when no known contract names its agent. */
const HIDDEN = "<hidden: no contract of this A2A agent>";

/** Whether the call is an accept of the A2A client of `call.target` (`callNameOf`). */
const isA2ACall = (call: OutboundCallRecord): boolean => {
  const name = `a2a.${call.target}`;
  return call.name === name || call.name.startsWith(`${name}.`);
};

/** What hides the sensitive fields of one side of an A2A call's message parts. */
function partHiderOf(
  deps: TreeDeps,
  agent: string,
  side: CallSide,
  mask: FieldMask,
): ((part: unknown) => unknown) | undefined {
  const dtos = callDtosOf(deps.graph, agent, side);
  if (dtos === undefined) return undefined;
  const own = ownDtosOf(deps.graph, agent, side);
  // its own contract's fields by name first: a part may hold less than the DTO (its files are parts of their own)
  const byName = (value: unknown): unknown =>
    own.reduce((shown, dto) => maskedDtoValue(dto, shown, mask, FileDto), value);
  const hidden = (value: unknown): unknown => maskedSensitiveValue(dtos, byName(value), mask);
  return (part) => {
    if (!isRecord(part)) return part;
    if ("data" in part) return { ...part, data: hidden(part.data) };
    // a text part is the `text` of a DTO that holds nothing else
    return "text" in part ? Object.assign({}, part, hidden({ text: part.text })) : part;
  };
}

/** `text`, the JSON of a list of parts or of a message that holds one, with each part through `hide`. */
function hiddenParts(text: unknown, hide: ((part: unknown) => unknown) | undefined): unknown {
  if (hide === undefined || typeof text !== "string") return HIDDEN;
  const wire = parsedJson(text)?.value;
  if (Array.isArray(wire)) return JSON.stringify(wire.map(hide));
  if (isRecord(wire) && Array.isArray(wire.parts))
    return JSON.stringify({ ...wire, parts: wire.parts.map(hide) });
  return HIDDEN;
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
  const parsed = parsedJson(text);
  if (parsed === undefined) return text;
  const mask = storedFieldMask(deps.pii);
  const { value } = parsed;
  const member = MESSAGE_OF[side];
  if (isA2ACall(call) && isRecord(value) && member in value) {
    const hide = partHiderOf(deps, call.target, side, mask);
    return JSON.stringify({ ...value, [member]: hiddenParts(value[member], hide) });
  }
  return JSON.stringify(maskedSensitiveValue(recordDtosOf(deps.graph), value, mask));
}

/**
 * The workflows a call may be one of: every one of `all` with the call's workflow name, each under the policies of
 * every way to it; every one for a name the application does not list any more (fail closed).
 */
function callersOf(all: readonly TreeDeps[], workflow: string): readonly TreeDeps[] {
  const named = all.filter((deps) => deps.config.name === workflow);
  return named.length === 0 ? all : named;
}

/** `call` with the sensitive fields of its request and result hidden, as `callers` declare them. */
function hiddenBy(callers: readonly TreeDeps[], call: OutboundCallRecord): OutboundCallRecord {
  // an A2A call: by those whose contracts name its agent; by all when none does, which hides its message whole
  const known = callers.filter(
    ({ graph }) => callDtosOf(graph, call.target, "input") !== undefined,
  );
  const by = isA2ACall(call) && known.length > 0 ? known : callers;
  const hide = (side: CallSide, text: string): string =>
    by.reduce((shown, deps) => hiddenText(deps, call, side, shown), text);
  return {
    ...call,
    request: hide("input", call.request),
    ...(call.result === undefined ? {} : { result: hide("output", call.result) }),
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
    const request = await masked(call.request);
    return {
      ...call,
      request,
      ...(call.result === undefined ? {} : { result: await masked(call.result) }),
    };
  };
}
