import type { OperationModel } from "./openapi-spec.js";

/**
 * The API's injectable client: `services/<name>-api.service.ts`, class `<Name>ApiService` (an
 * `@Injectable` named by its role, #280), reached through the ports of what the operations do.
 */
export interface ApiNames {
  readonly title: string;
  readonly className: string;
  readonly field: string;
  readonly module: string;
  /** The ports' prefix: `PetsApi` → `PetsApiReadPort`. */
  readonly port: string;
}

/** What a repeat of an operation does, and so how its tool calls the API. */
export type OperationEffect = "read" | "fenced" | "keyed" | "bare";

/** HTTP's safe methods read. */
const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);
/** HTTP's idempotent writes: a repeat leaves the same state. */
const IDEMPOTENT_METHODS: ReadonlySet<string> = new Set(["PUT", "DELETE"]);

/**
 * `GET`/`HEAD`/`OPTIONS` read; an operation with an idempotency header is keyed (`Idempotency.sendOnce`);
 * `PUT`/`DELETE` are idempotent by HTTP's semantics (`Idempotency.fenced`); any other call may repeat
 * after a takeover, and says so.
 */
export function effectOf(op: OperationModel): OperationEffect {
  if (SAFE_METHODS.has(op.method)) return "read";
  if (op.idempotencyHeader !== undefined) return "keyed";
  return IDEMPOTENT_METHODS.has(op.method) ? "fenced" : "bare";
}

export const PORTS = [
  {
    suffix: "ReadPort",
    effect: '"reads"',
    reason: undefined,
    doc: "What the generated tools of `GET`, `HEAD` and `OPTIONS` operations read the API through.",
  },
  {
    suffix: "IdempotentWritePort",
    effect: '"writes-idempotent"',
    reason: "HTTP PUT/DELETE idempotent by HTTP semantics",
    doc: "What the generated tools of `PUT` and `DELETE` operations write the API through.",
  },
  {
    suffix: "ExternalWritePort",
    effect: '"writes-external"',
    reason: undefined,
    doc: "What the generated tools of the other writes call the API through: a call that leaves the system.",
  },
] as const;

export type PortSpec = (typeof PORTS)[number];

/** The port each kind of operation goes through. */
export const PORT_OF: Readonly<Record<OperationEffect, PortSpec["suffix"]>> = {
  read: "ReadPort",
  fenced: "IdempotentWritePort",
  keyed: "ExternalWritePort",
  bare: "ExternalWritePort",
};

export const portOf = (api: ApiNames, effect: OperationEffect): string =>
  `${api.port}${PORT_OF[effect]}`;

/** `key: [A, B],` — the list moves one name per line when the entry is too long. */
