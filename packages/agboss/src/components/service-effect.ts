import { ConfigError } from "../core/error-families/config-errors.js";
import type { Class } from "./injection.js";

/**
 * What a service, an abstract port, an `InjectionToken`, an `@McpServer` or an `@A2AAgent` says it
 * does to the outside world (#1459, decisions 31, 41 & 48 of #1453): the one statement `agboss check`
 * takes on trust — every tool and action above it is checked against it.
 *
 * - `"pure"` — it touches nothing outside the process;
 * - `"reads"` — it reads another system, changes nothing there;
 * - `"writes-idempotent"` — it writes in a way a repeat does not change (an SQL `UPSERT`, an HTTP
 *   `PUT` or a call with the client's own key), and says why in `reason`;
 * - `"writes-db"` — it writes the application's own database: only inside `Idempotency.runOnce`;
 * - `"writes-external"` — it calls a system that does something: only inside `Idempotency.sendOnce`.
 *
 * What a service says is believed, not proved: a service that says it reads and writes is not caught.
 */

/** The five classes, from the weakest. */
export type ServiceEffectClass =
  "pure" | "reads" | "writes-idempotent" | "writes-db" | "writes-external";

/** The statement as the options of `@Injectable`, `@Port` and `InjectionToken` carry it; `reason` belongs to `"writes-idempotent"`. */
export type ServiceEffectOptions =
  | {
      readonly effect?: "pure" | "reads" | "writes-db" | "writes-external";
      readonly reason?: never;
    }
  | {
      readonly effect: "writes-idempotent";
      /** What makes a repeat harmless (`"SQL ON CONFLICT DO NOTHING"`): printed by `agboss describe`; not empty. */
      readonly reason: string;
    };

/** What an abstract `@Port` says: the effect is required; `fenced: true` marks a `writes-idempotent` port whose implementations fence their own writes through `Idempotency`. */
export type PortEffectOptions =
  | {
      readonly effect: "pure" | "reads" | "writes-db" | "writes-external";
      readonly reason?: never;
      readonly fenced?: never;
    }
  | {
      readonly effect: "writes-idempotent";
      /** What makes a repeat harmless (`"SQL ON CONFLICT DO NOTHING"`): printed by `agboss describe`; not empty. */
      readonly reason: string;
      /** `true` when every bound implementation fences its own writes through `Idempotency` (#1459, Decision 146). */
      readonly fenced?: true;
    };

/** What an `@McpServer` and an `@A2AAgent` can say: they never write the application's own database. */
export type ExternalEffectOptions =
  | {
      readonly effect?: "reads" | "writes-external";
      readonly reason?: never;
    }
  | {
      readonly effect: "writes-idempotent";
      readonly reason: string;
    };

/** The statement as the decorators record it (a JS caller may get it wrong: `agboss check` says so). */
export interface RecordedServiceEffect {
  readonly effect?: ServiceEffectClass;
  readonly reason?: string;
  readonly fenced?: true;
}

const CLASSES: readonly ServiceEffectClass[] = [
  "pure",
  "reads",
  "writes-idempotent",
  "writes-db",
  "writes-external",
];

/** Whether a value is one of the five classes. */
export const isServiceEffect = (value: unknown): value is ServiceEffectClass =>
  CLASSES.includes(value as ServiceEffectClass);

/** Whether a class changes something: anything above `"reads"`. */
export const isWriting = (effect: ServiceEffectClass | undefined): boolean =>
  effect === "writes-idempotent" || effect === "writes-db" || effect === "writes-external";

/**
 * Whether a statement `port` of a port is covered by `implementation`'s own: effect subtyping
 * (`pure <: reads <: writes-idempotent <: writes-db | writes-external`) — an implementation that says
 * less than the port it serves understates itself.
 */
export function covers(implementation: ServiceEffectClass, port: ServiceEffectClass): boolean {
  if (implementation === port) return true;
  const rank = (one: ServiceEffectClass): number => CLASSES.indexOf(one);
  if (port === "writes-db" || port === "writes-external") return false;
  return rank(implementation) >= rank(port);
}

/** A problem of a statement, or `undefined` when it is whole. */
export function statementProblemOf(
  statement: RecordedServiceEffect | undefined,
): "unknown" | "reason-required" | "reason-unexpected" | undefined {
  if (statement?.effect === undefined)
    return statement?.reason === undefined ? undefined : "reason-unexpected";
  if (!isServiceEffect(statement.effect)) return "unknown";
  const hasReason = typeof statement.reason === "string" && statement.reason.trim() !== "";
  if (statement.effect === "writes-idempotent") return hasReason ? undefined : "reason-required";
  return statement.reason === undefined ? undefined : "reason-unexpected";
}

/** Throws when the statement of something built by a decorator or a constructor is not whole. */
export function assertStatement(what: string, statement: RecordedServiceEffect): void {
  const problem = statementProblemOf(statement);
  if (problem === undefined) return;
  const text = {
    unknown: "an effect that is none of pure, reads, writes-idempotent, writes-db, writes-external",
    "reason-required": "writes-idempotent without a reason — say what makes a repeat harmless",
    "reason-unexpected":
      "a reason beside an effect that takes none (only writes-idempotent has one)",
  }[problem];
  throw new ConfigError.Option({ message: `${what}: ${text}` });
}

const ports = new WeakMap<Class, RecordedServiceEffect>();

/** Records the statement of an abstract port (`@Port`). */
export function recordPortEffect(port: Class, statement: RecordedServiceEffect): void {
  ports.set(port, statement);
}

/** The statement of an abstract port; `undefined` for a class that is no `@Port`. */
export const portEffectOf = (port: Class): RecordedServiceEffect | undefined => ports.get(port);
