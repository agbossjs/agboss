import { createHmac, randomBytes } from "node:crypto";
import { ConfigError } from "../../core/error-families/config-errors.js";
import { keyTextRuleOf } from "../../core/key-text-rule.js";
import { DEFAULT_TENANT_ID } from "../../flow/context/tenant-context.js";
import { timeoutOn, type Clock } from "../../infrastructure/clock.js";
import { LogLevel, type FrameworkLog } from "../../infrastructure/logger.js";
import type { LogPipeline } from "../../logging/log-pipeline.js";
import { seconds } from "../../units/index.js";
import { MIN_TOKEN_BYTES } from "./bearer-auth.js";
import { secretTextOf } from "./config-value.js";
import type { ControlPlaneHttpOptions } from "./options.js";
import type { ControlPlaneRefusal } from "./refusal.js";
import type { Change, ChangeRoute, ChangeTarget } from "./route-types.js";

/** What an entry names a person by who is erased, or whose pause another took over, in place of an id: a keyed, tenant-scoped pseudonym. */
export type Pseudonymizer = (tenantId: string, text: string) => string;

/** The pseudonymizer of a listener: HMAC-SHA256 under `auditKey`, else — and the log says so — under a key made now. */
export function pseudonymizer(options: ControlPlaneHttpOptions, log: FrameworkLog): Pseudonymizer {
  const key =
    options.auditKey === undefined
      ? randomBytes(MIN_TOKEN_BYTES)
      : Buffer.from(secretTextOf("auditKey", options.auditKey, options.env ?? process.env));
  if (key.length < MIN_TOKEN_BYTES)
    throw new ConfigError.Option({
      message: `[control.audit-key-weak] auditKey is shorter than ${String(MIN_TOKEN_BYTES)} bytes: an operator could be guessed from the pseudonym`,
    });
  if (options.auditKey === undefined)
    log.warn(
      "control.audit-key-missing",
      "the control plane has no auditKey: the pseudonyms of its audit entries (erasures, overridden assignees) change at every start and differ between instances — name a secret",
    );
  return (tenantId, text) =>
    createHmac("sha256", key).update(`${tenantId}\0${text}`).digest("hex").slice(0, 16);
}

/** What the audit of a listener writes with. */
export interface AuditParts {
  readonly pipeline: Pick<LogPipeline, "taken">;
  readonly clock: Clock;
  readonly pseudonymOf: Pseudonymizer;
}

/** What became of a change. */
export interface ChangeEnd {
  /** What the change was refused with or failed as; none when it went through. */
  readonly refusal: ControlPlaneRefusal | undefined;
  /** The status the client was sent; `0` when nothing was. */
  readonly status: number;
  /** The client had gone before its answer was sent. */
  readonly isAborted: boolean;
}

/** How long a change waits for its entry: a log that hangs holds up neither an emergency nor a refusal. */
const WRITE_WITHIN = seconds(5);

type Attributes = Record<string, string | number | boolean>;

/** An id as an entry may hold it: a text that is no key's — a line break, a kilobyte — is said to be none. */
const shownId = (id: string): string => (keyTextRuleOf(id) === undefined ? id : "(not a key)");

/** How many ids of a list an entry holds: a request does not decide how long an entry is. */
const SHOWN_IDS = 10;

/** One value of a change's target as an entry holds it; a list is the JSON text of its first ids. */
function shownTarget(value: ChangeTarget[string]): string | boolean | number {
  if (typeof value === "string") return shownId(value);
  return typeof value === "object" ? JSON.stringify(value.slice(0, SHOWN_IDS).map(shownId)) : value;
}

const outcomeOf = ({ refusal }: ChangeEnd): string => {
  if (refusal === undefined) return "succeeded";
  return refusal.status === 500 || refusal.status === 200 ? "failed" : "refused";
};

/**
 * The audit of one change (#1626, ADR-0047): two `control.audit` entries under the request's id, which the answer carries as
 * `x-request-id` — `attempted` before the application is asked, `outcome` once the change and its answer are over. Both say the
 * action, the operator (the principal's actor, never the request's), the tenant the request named and the ids of what it is
 * about, whatever the application's PII policies mask; the outcome adds the status, what became of it, whether a failure may
 * have come after the change was made (`mayHaveRun`) and the code of its refusal. A request refused before it was
 * attempted leaves the outcome alone. An erasure's entries name the operator and what is forgotten by keyed pseudonyms:
 * those ids are what a request may ask the system to forget (one refused before its tenant was read has the operator's
 * pseudonym in the default tenant). An override of a pause's assignees names the persons it passed over the same way. No entry holds a body, a reason, an instruction or a pause's id.
 */
export class ChangeAudit {
  constructor(
    private readonly parts: AuditParts,
    private readonly route: ChangeRoute,
    private readonly actorId: string,
    private readonly requestId: string,
  ) {}

  /** The entry before the change: whether the application's log took it. */
  async attempted(change: Change): Promise<boolean> {
    return this.#written("attempted", change, {});
  }

  /** The entry after it; one that cannot be written undoes nothing (the log told the process). */
  async outcome(change: Change | undefined, end: ChangeEnd): Promise<void> {
    await this.#written("outcome", change, {
      status: end.status,
      outcome: outcomeOf(end),
      ...(end.refusal === undefined ? {} : { errorCode: end.refusal.code }),
      ...(end.refusal?.mayHaveRun === true ? { mayHaveRun: true } : {}),
      ...change?.result?.(),
      ...(end.isAborted ? { aborted: true } : {}),
    });
  }

  async #written(phase: string, change: Change | undefined, more: Attributes): Promise<boolean> {
    const { pipeline, clock } = this.parts;
    const { action } = this.route;
    const taken = pipeline.taken({
      level: LogLevel.Info,
      code: "control.audit",
      message: `control plane: ${action} (${phase})`,
      // the plane's own words and ids, checked as keys: the application's masks would make two operators one
      own: { phase, action, requestId: this.requestId, ...this.#about(change), ...more },
      ...(change?.tenantId === undefined ? {} : { given: { tenantId: change.tenantId } }),
    });
    // Stryker disable next-line ArrowFunction: late.signal.reason is never read
    const late = timeoutOn(clock, WRITE_WITHIN, () => new Error("the audit entry was not taken"));
    try {
      return await Promise.race([
        taken,
        new Promise<boolean>((resolve) => {
          late.signal.addEventListener("abort", () => {
            resolve(false);
          });
        }),
      ]);
    } finally {
      late.release();
    }
  }

  /** The assignees that `anyAssignee` passed over: the first ones as pseudonyms, and how many there were. */
  #bypassed(tenantId: string, assignees: readonly string[] | undefined): Attributes {
    if (assignees === undefined) return {};
    const { pseudonymOf } = this.parts;
    return {
      bypassedAssignees: shownTarget(
        assignees.slice(0, SHOWN_IDS).map((id) => pseudonymOf(tenantId, id)),
      ),
      bypassedAssigneeCount: assignees.length,
    };
  }

  /** Who and what: the same in both entries. */
  #about(change: Change | undefined): Attributes {
    const { pseudonymOf } = this.parts;
    const tenantId = change?.tenantId ?? DEFAULT_TENANT_ID;
    const { forgets, bypasses } = change ?? {};
    return {
      ...(this.route.isErasure === true
        ? { operator: pseudonymOf(tenantId, this.actorId) }
        : { actorId: this.actorId }),
      ...Object.fromEntries(
        Object.entries(change?.target ?? {}).map(([name, value]) => [name, shownTarget(value)]),
      ),
      ...(forgets === undefined
        ? {}
        : { subject: pseudonymOf(tenantId, `${forgets.kind}\0${forgets.key}`) }),
      ...this.#bypassed(tenantId, bypasses),
      ...(change?.isDryRun === true ? { dryRun: true } : {}),
    };
  }
}
