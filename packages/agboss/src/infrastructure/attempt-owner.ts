import { createHash, randomUUID } from "node:crypto";
import type { FencedEffectOrigin } from "./effect-key.js";
import type { OutboundCallRecord } from "./outbound-call-record.js";

/**
 * Who made an attempt of an outbound call (#1621). A call's record names the step that recorded it; another execution may send
 * it again under its business key, and the effect is then that one's. The owner id a caller mints for each attempt says so: a
 * random part, then the step — every store keeps the id with the attempt already, as opaque text of at most 255 characters.
 * An owner without a step (minted by a version up to 0.1.3, or on purpose) says nothing.
 */

/** The longest owner id: a column of a store outside the core. */
const OWNER_MAX = 255;

/** The random part: a UUID. An execution id may hold any character, so the parts are cut by length. */
const ID_LENGTH = 36;

const DIGEST = /^sha256:[0-9a-f]{64}$/u;

/** What an owner names a step too long for it by: whether it is the same execution can still be told. */
const digestOf = (executionId: string): string =>
  `sha256:${createHash("sha256").update(executionId).digest("hex")}`;

/** A new attempt's owner id, naming the step that makes it; none for an attempt nobody can say whose effect it is. */
export function mintedOwner(maker: FencedEffectOrigin | undefined): string {
  const id = randomUUID();
  if (maker === undefined) return id;
  const { executionId, nodeId, visitNumber, itemIndex } = maker;
  const item = itemIndex === undefined ? [] : [itemIndex];
  const named = `${id}@${JSON.stringify([executionId, nodeId, visitNumber, ...item])}`;
  return named.length <= OWNER_MAX ? named : `${id}#${digestOf(executionId)}`;
}

/** The maker of an attempt, as its owner id tells it to `readerId`, the execution that asks. */
export interface AttemptMaker {
  /** The execution; for one too long to be named and not the reader's: its digest. `undefined`: not known. */
  readonly executionId: string | undefined;
  /** Its step, when the record names it. */
  readonly step?: FencedEffectOrigin | undefined;
}

function stepIn(text: string): FencedEffectOrigin | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    const [executionId, nodeId, visitNumber, itemIndex] = parsed as readonly unknown[];
    if (
      typeof executionId === "string" &&
      typeof nodeId === "string" &&
      typeof visitNumber === "number"
    )
      return {
        executionId,
        nodeId,
        visitNumber,
        ...(typeof itemIndex === "number" ? { itemIndex } : {}),
      };
  } catch {
    // non-JSON or non-iterable text yields undefined below
  }
  return undefined;
}

function ownerPartsOf(attemptOwner: string | undefined): {
  readonly mark: string | undefined;
  readonly text: string;
} {
  if (typeof attemptOwner === "string")
    return { mark: attemptOwner[ID_LENGTH], text: attemptOwner.slice(ID_LENGTH + 1) };
  // Stryker disable next-line ObjectLiteral: equivalent: when mark is undefined, text is never read
  return {
    mark: undefined,
    // Stryker disable next-line StringLiteral: equivalent: when mark is undefined, text is never read
    text: "",
  };
}

function firstAttemptMaker(
  executionId: string | undefined,
  step: OutboundCallRecord["step"] | undefined,
  mark: string | undefined,
  text: string,
): AttemptMaker {
  const itemIndex = mark === "@" ? stepIn(text)?.itemIndex : undefined;
  const item = itemIndex === undefined ? {} : { itemIndex };
  return {
    executionId,
    step:
      step === undefined || executionId === undefined
        ? undefined
        : { executionId, ...step, ...item },
  };
}

/**
 * Who made the current attempt of `found`. The first attempt is its recorder's, whatever its owner id says; a later one is known
 * by its owner id only.
 */
export function makerOfAttempt(
  found: Partial<Pick<OutboundCallRecord, "attempt" | "attemptOwner" | "executionId" | "step">>,
  readerId: string,
): AttemptMaker {
  const { attempt, attemptOwner, executionId, step } = found;
  const { mark, text } = ownerPartsOf(attemptOwner);
  if (attempt === 1) return firstAttemptMaker(executionId, step, mark, text);
  if (mark === "#" && DIGEST.test(text))
    return { executionId: text === digestOf(readerId) ? readerId : text };
  const named = mark === "@" ? stepIn(text) : undefined;
  return { executionId: named?.executionId, step: named };
}
