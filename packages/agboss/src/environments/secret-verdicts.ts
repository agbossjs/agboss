import type { Secret } from "./secret.js";

/** What the callers of a server tell a rotating secret of the values it was sent (#1619); a secret that is not rotating hears nothing. */

/** What a server's answer says of a value it was sent: refused, perhaps refused (another part of the request may be), accepted. */
export type Said = "refused" | "doubted" | "accepted";

/** What a rotating secret does with what servers say of its values. */
export interface RotatingSecret {
  readonly told: (said: Said, value: string | undefined) => void;
  /** Ends when no fetch that may replace `value` is in flight: at once when it is replaced already, or none is made. */
  readonly settled: (value: string) => Promise<void>;
}

const registry = new WeakMap<Secret, RotatingSecret>();

/** `secret` rotates: `rotating` hears what servers say of its values. */
export function secretRotates(secret: Secret, rotating: RotatingSecret): void {
  registry.set(secret, rotating);
}

/**
 * The server refused `secret`: it is fetched again (once for any number of callers). Say the value that was refused
 * (`refused`): a refusal of a value the secret has moved on from is ignored. A secret that is not rotating is not touched.
 */
export function secretInvalidate(secret: Secret, refused?: string): void {
  registry.get(secret)?.told("refused", refused);
}

/**
 * A server refused a request `value` had a part in — a token derived from it, a header beside the credential —, which says
 * nothing sure of it: it is fetched again, as rarely as a refused one, and served meanwhile.
 */
export function secretDoubted(secret: Secret, value: string): void {
  registry.get(secret)?.told("doubted", value);
}

/** The server accepted a request that carried `value`: an earlier refusal of it was not the value's fault. */
export function secretAccepted(secret: Secret, value: string): void {
  registry.get(secret)?.told("accepted", value);
}

/**
 * Waits for the fetch a refusal of `value` started, or joined: the secret then holds the store's answer, or still `value`.
 * A secret that is not rotating is settled as it is. Never fails; its bound is the store's own, and the caller's to cut.
 */
export async function secretSettled(secret: Secret, value: string): Promise<void> {
  await registry.get(secret)?.settled(value);
}
