import { AGBossError } from "../core/errors.js";
import type { Clock } from "../infrastructure/clock.js";
import { SILENT_LOG, type FrameworkLog } from "../infrastructure/logger.js";
import type { Ttl } from "../units/index.js";
import { seconds, type Milliseconds } from "../units/index.js";
import { MAX_TIMER_DELAY } from "../units/timer-limits.js";
import { secretFetchFailedError } from "./environment-rules.js";
import { liveSecret, type Secret } from "./secret.js";
import { failureText, unusableText, valueOfPayload } from "./secret-payload.js";
import { groupsOf, type Cell, type Group } from "./secret-groups.js";

/**
 * Secrets a cloud store rotates under a running application (#1619). `SecretRotationManager.start` fetches every
 * bound secret once, fail-closed, and hands back a live `Secret` per binding: `reveal()` stays synchronous and gives
 * the value of the moment. Behind it each store fetch is one *group* — one `(provider, secretId, version)`, however many
 * JSON keys read it — renewed on the application's clock, fail-open: a store that is down leaves the value in hand in
 * place, warns and is asked again after a backoff. A caller the server refused says so with `secretInvalidate`, naming
 * the value it was refused: one fetch follows (a fetch already in flight is not joined, it may hold the refused value),
 * a refusal of a value that has moved on is ignored, and refusals are rate-limited, so a 401 that is not the key's fault
 * is no storm of calls to the store. While a refused value cannot be replaced it is no longer served.
 */

/** What a store gives for a secret: its text, and how long the store says it holds, when it says. */
export interface SecretValueLease {
  readonly value: string;
  readonly ttl?: Milliseconds | undefined;
  readonly version?: string | undefined;
}

/** What a store is asked for: the whole payload of a secret (a JSON key is read out of it here, once per fetch). */
export interface SecretTarget {
  readonly secretId: string;
  /** A name or number the store resolves (an AWS version stage, a Google or Vault version). */
  readonly version?: string | undefined;
  /** An exact, immutable version id (AWS `VersionId`). */
  readonly versionId?: string | undefined;
}

/** A secret store: a cloud's, or an enterprise's own. */
export interface SecretSourceProvider {
  readonly kind: string;
  /** What messages say of it: never a value. */
  readonly describes: string;
  /** The key a binding that names none reads of a payload that is an object (Vault's `value`); none: the whole text. */
  readonly defaultJsonKey?: string | undefined;
  /**
   * Whether `version` names content that never changes (a numeric Google or Vault version): the one pin a key stored data is
   * sealed under accepts. A store that does not say has none: its `version` moves.
   */
  isImmutableVersion?(version: string): boolean;
  resolve(
    target: SecretTarget,
    context: { readonly fetch: typeof fetch; readonly clock: Clock; readonly signal: AbortSignal },
  ): Promise<SecretValueLease>;
}

/** One secret of the application: where it is and which key reads it. */
export interface SecretBinding {
  /** The `defineEnv` key, for messages. */
  readonly key: string;
  readonly provider: SecretSourceProvider;
  readonly secretId: string;
  readonly jsonKey?: string | undefined;
  readonly version?: string | undefined;
  readonly versionId?: string | undefined;
  /** How often to ask the store; `Ttl.Forever` never; a lease's own ttl may ask sooner (not for `Ttl.Forever`). */
  readonly refreshInterval?: Milliseconds | Ttl.Forever | undefined;
}

export interface SecretRotationOptions {
  readonly clock: Clock;
  readonly fetch: typeof fetch;
  readonly log?: FrameworkLog | undefined;
  /** In [0, 1): the jitter; default `Math.random`. */
  readonly random?: (() => number) | undefined;
}

/**
 * A rotating secret the store could not renew, and the value held was refused: read while a request is made, it is told as
 * the provider's failure there (`ModelProviderFailureError`); the start's failure is `[environment.secret-fetch-failed]`.
 * Names the key and the store, never a value.
 */
export class SecretUnavailableError extends AGBossError {
  static override readonly code = "environment.secret-unavailable" as const;
  declare readonly code: typeof SecretUnavailableError.code;

  constructor(options: { readonly message: string }) {
    super(options.message, {});
  }
}

/** The first retry after a failed refresh waits this long, doubling to the most. */
const FIRST_BACKOFF = seconds(1);
const MOST_BACKOFF = seconds(30);
/** A lease's ttl is renewed at this share of it. */
const TTL_SHARE = 0.8;
/** The wait is shortened by up to this share, so a fleet does not ask a store at one instant. */
const JITTER = 0.1;

const registry = new WeakMap<Secret, { readonly refresh: (refused: string | undefined) => void }>();

/**
 * The server refused `secret`: it is fetched again (once for any number of callers). Say the value that was refused
 * (`refused`): a refusal of a value the secret has moved on from is ignored. A secret that is not rotating is not touched.
 */
export function secretInvalidate(secret: Secret, refused?: string): void {
  registry.get(secret)?.refresh(refused);
}

export class SecretRotationManager {
  readonly #options: SecretRotationOptions;
  readonly #stop = new AbortController();
  readonly #groups: Group[] = [];

  constructor(options: SecretRotationOptions) {
    this.#options = options;
  }

  /** Fetches every binding once and keeps them fresh; any failure stops the lot and throws `[environment.secret-fetch-failed]`. */
  async start(bindings: readonly SecretBinding[]): Promise<ReadonlyMap<SecretBinding, Secret>> {
    const groups = groupsOf(bindings);
    try {
      await Promise.all(groups.map((group) => this.#fetch(group, true)));
    } catch (error) {
      this.#stop.abort();
      throw error;
    }
    const held = new Map<SecretBinding, Secret>();
    for (const group of groups) {
      this.#groups.push(group);
      for (const cell of group.cells) held.set(cell.binding, this.#secretOf(group, cell));
      this.#arm(group);
    }
    return held;
  }

  /** Stops every timer, aborts every fetch in flight and waits for them to end; a late answer changes nothing. */
  async close(): Promise<void> {
    this.#stop.abort();
    await Promise.allSettled(this.#groups.map((group) => group.flight ?? Promise.resolve()));
  }

  #secretOf(group: Group, cell: Cell): Secret {
    const secret = liveSecret(cell.binding.key, () => {
      if (cell.refused === cell.value && group.isFailing)
        throw new SecretUnavailableError({
          message: `${failureText(group.bindings, undefined)}, and the secret it holds was refused`,
        });
      return cell.value;
    });
    registry.set(secret, {
      refresh: (refused) => {
        this.#invalidate(group, cell, refused);
      },
    });
    return secret;
  }

  /** `cell`'s value was refused: fetch again, unless it has moved on, or a refusal fetched a moment ago. */
  #invalidate(group: Group, cell: Cell, refused: string | undefined): void {
    if (this.#stop.signal.aborted) return;
    if (refused !== undefined && cell.value !== refused) return;
    cell.refused = cell.value;
    const now = this.#options.clock.monotonicNow();
    if (
      group.lastInvalidatedAt !== undefined &&
      now - group.lastInvalidatedAt < group.invalidateGap
    )
      return;
    group.lastInvalidatedAt = now;
    // a fetch in flight may hold the refused value: another follows it, never one joined
    if (group.flight === undefined) void this.#refresh(group);
    else group.isAgain = true;
  }

  /** One fetch for any number of callers, its outcome kept in the group; the next one armed. */
  #refresh(group: Group): Promise<void> {
    if (this.#stop.signal.aborted) return Promise.resolve();
    group.flight ??= this.#fetch(group, false)
      .then(() => {
        group.backoff = 0;
        group.isFailing = false;
        // the store still gives a refused value: ask it less and less often
        const isSame = group.cells.some((cell) => cell.refused === cell.value);
        group.invalidateGap = isSame
          ? Math.min(group.invalidateGap * 2, MOST_BACKOFF)
          : FIRST_BACKOFF;
      })
      .catch((error: unknown) => {
        if (this.#stop.signal.aborted) return;
        group.backoff =
          group.backoff === 0 ? FIRST_BACKOFF : Math.min(group.backoff * 2, MOST_BACKOFF);
        group.isFailing = true;
        this.#warn(
          // made by `#fetch`, of the framework's own words
          error instanceof Error ? error.message : failureText(group.bindings, undefined),
        );
      })
      .finally(() => {
        group.flight = undefined;
        if (group.isAgain) {
          group.isAgain = false;
          void this.#refresh(group);
        } else this.#arm(group);
      });
    return group.flight;
  }

  #warn(message: string): void {
    (this.#options.log ?? SILENT_LOG).warn("environment.secret-refresh-failed", message);
  }

  /** Asks the store and, when every binding can read the answer, replaces the values together. */
  async #fetch(group: Group, isStart: boolean): Promise<void> {
    const [first] = group.bindings;
    if (first === undefined) return;
    const { clock, fetch } = this.#options;
    let lease: SecretValueLease;
    try {
      lease = await first.provider.resolve(
        { secretId: first.secretId, version: first.version, versionId: first.versionId },
        { fetch, clock, signal: this.#stop.signal },
      );
    } catch (error) {
      // whatever the store threw, its message is not kept: it may quote what the store was answered
      const text = failureText(group.bindings, error);
      throw isStart ? secretFetchFailedError(text) : new Error(text);
    }
    if (this.#stop.signal.aborted && !isStart) return;
    const values = group.cells.map((cell) => {
      const value = valueOfPayload(
        lease.value,
        cell.binding.jsonKey,
        first.provider.defaultJsonKey,
      );
      if (value === undefined) throw secretFetchFailedError(unusableText(cell.binding));
      return { cell, value };
    });
    for (const { cell, value } of values) cell.value = value;
    // a ttl that is no positive number is no lease at all
    group.ttl =
      lease.ttl !== undefined && Number.isFinite(lease.ttl) && lease.ttl > 0
        ? lease.ttl
        : undefined;
  }

  /** The next refresh: the interval, or 80 % of the lease's ttl when that is sooner, less its jitter; after a failure, the backoff. */
  #arm(group: Group): void {
    group.timer?.abort();
    if (this.#stop.signal.aborted) return;
    const planned = group.backoff > 0 ? group.backoff : this.#scheduled(group);
    if (planned === Number.POSITIVE_INFINITY) return;
    const timer = new AbortController();
    group.timer = timer;
    const signal = AbortSignal.any([timer.signal, this.#stop.signal]);
    const wait = Math.min(Math.max(planned, FIRST_BACKOFF), MAX_TIMER_DELAY) as Milliseconds;
    void this.#options.clock.sleep(wait, signal).then(() => {
      if (!signal.aborted) void this.#refresh(group);
    });
  }

  #scheduled(group: Group): number {
    // a pinned secret is asked once: no lease's ttl asks again
    if (group.isPinned) return Number.POSITIVE_INFINITY;
    const random = (this.#options.random ?? Math.random)();
    const due = Math.min(group.interval, (group.ttl ?? Number.POSITIVE_INFINITY) * TTL_SHARE);
    return due * (1 - JITTER + JITTER * random);
  }
}
