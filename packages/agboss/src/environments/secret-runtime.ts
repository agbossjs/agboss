import { ConfigError } from "../core/error-families/config-errors.js";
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
 * place, warns and is asked again after a backoff. A caller the server refused says so with `secretInvalidate`: one
 * fetch follows, however many say it at once, and while that fetch fails the refused value is no longer served.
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
  readonly version?: string | undefined;
}

/** A secret store: a cloud's, or an enterprise's own. */
export interface SecretSourceProvider {
  readonly kind: string;
  /** What messages say of it: never a value. */
  readonly describes: string;
  /** The key a binding that names none reads of a payload that is an object (Vault's `value`); none: the whole text. */
  readonly defaultJsonKey?: string | undefined;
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
  /** How often to ask the store; `Ttl.Forever` never; a lease's own ttl may ask sooner. */
  readonly refreshInterval?: Milliseconds | Ttl.Forever | undefined;
}

export interface SecretRotationOptions {
  readonly clock: Clock;
  readonly fetch: typeof fetch;
  readonly log?: FrameworkLog | undefined;
  /** In [0, 1): the jitter; default `Math.random`. */
  readonly random?: (() => number) | undefined;
}

/** The first retry after a failed refresh waits this long, doubling to the most. */
const FIRST_BACKOFF = seconds(1);
const MOST_BACKOFF = seconds(30);
/** A lease's ttl is renewed at this share of it. */
const TTL_SHARE = 0.8;
/** The wait is shortened by up to this share, so a fleet does not ask a store at one instant. */
const JITTER = 0.1;

const registry = new WeakMap<Secret, { readonly refresh: () => void }>();

/** The server refused `secret`: it is fetched again at once (once for any number of callers). A secret that is not rotating is not touched. */
export function secretInvalidate(secret: Secret): void {
  registry.get(secret)?.refresh();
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
    await Promise.allSettled(this.#groups.map((group) => group.flight));
  }

  #secretOf(group: Group, cell: Cell): Secret {
    const secret = liveSecret(cell.binding.key, () => {
      if (group.isRejected && group.isFailing)
        throw secretFetchFailedError(
          `${failureText(group.bindings, undefined)}, and the secret it holds was refused`,
        );
      return cell.value;
    });
    registry.set(secret, { refresh: () => this.#invalidate(group) });
    return secret;
  }

  #invalidate(group: Group): void {
    group.isRejected = true;
    void this.#refresh(group);
  }

  /** One fetch for any number of callers, its outcome kept in the group; the next one armed. */
  #refresh(group: Group): Promise<void> {
    group.flight ??= this.#fetch(group, false)
      .then(() => {
        group.backoff = 0;
        group.isFailing = false;
        group.isRejected = false;
      })
      .catch((error: unknown) => {
        if (this.#stop.signal.aborted) return;
        group.backoff =
          group.backoff === 0 ? FIRST_BACKOFF : Math.min(group.backoff * 2, MOST_BACKOFF);
        group.isFailing = true;
        this.#warn(
          error instanceof ConfigError.Environment
            ? error.message
            : failureText(group.bindings, error),
        );
      })
      .finally(() => {
        group.flight = undefined;
        this.#arm(group);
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
        { secretId: first.secretId, version: first.version },
        { fetch, clock, signal: this.#stop.signal },
      );
    } catch (error) {
      throw isStart ? secretFetchFailedError(failureText(group.bindings, error)) : error;
    }
    if (this.#stop.signal.aborted && !isStart) return;
    const values = group.cells.map((cell) =>
      valueOfPayload(lease.value, cell.binding.jsonKey, first.provider.defaultJsonKey),
    );
    const bad = values.findIndex((value) => value === undefined);
    if (bad !== -1)
      throw secretFetchFailedError(unusableText(group.bindings[bad] as SecretBinding));
    group.cells.forEach((cell, index) => {
      cell.value = values[index] as string;
    });
    group.ttl = lease.ttl;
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
    const wait = Math.min(planned, MAX_TIMER_DELAY) as Milliseconds;
    void this.#options.clock.sleep(wait, signal).then(() => {
      if (!signal.aborted) void this.#refresh(group);
    });
  }

  #scheduled(group: Group): number {
    const random = (this.#options.random ?? Math.random)();
    const due = Math.min(group.interval, (group.ttl ?? Number.POSITIVE_INFINITY) * TTL_SHARE);
    return due * (1 - JITTER + JITTER * random);
  }
}
