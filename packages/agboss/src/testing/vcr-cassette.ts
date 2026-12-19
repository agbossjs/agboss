import type { DecisionOutcome } from "../llm/decision-response.js";
import type { RouteOutcome } from "../routers/index.js";
import { versionOf } from "../turns/index.js";
import type { FeatureHashes } from "../llm/features/feature-hash.js";
import { CassetteChange, StaleCassetteError } from "./errors.js";
import fs from "node:fs";
import { cassetteDiffOf } from "./vcr-diff.js";
import { missingOf } from "./vcr-miss.js";
import type { RecordedRequestSummary } from "./vcr-summary.js";
import {
  componentOfKey,
  staleComponentsOf,
  type CassetteHashes,
  type StaleComponent,
} from "./vcr-hashes.js";
import {
  CASSETTE_VERSION,
  readCassette,
  writeCassette,
  type CassetteContent,
  type Interaction,
  type StoredEmbedding,
  type StoredReply,
} from "./vcr-file.js";

export type { StoredReply } from "./vcr-file.js";

/** The request hash an interaction is found by: equal requests → equal hashes, on every machine. */
export const requestHashOf = (request: unknown): string => versionOf(request);

/** An interaction as the gateway records it: the cassette adds its component and hashes. */
export type RecordedCall = Interaction extends infer TKind
  ? TKind extends Interaction
    ? Omit<TKind, "component" | "promptHash" | "schemaHash">
    : never
  : never;

/** How a cassette answers: from its recordings, by recording everything, or the stale part only. */
enum CassetteMode {
  Replay = "replay",
  Record = "record",
  RecordStale = "record-stale",
  UpdateMissing = "update-missing",
}

/** The stale components of a cassette by name. */
function staleOf(content: CassetteContent, hashes: CassetteHashes): Map<string, StaleComponent> {
  return new Map(
    staleComponentsOf(content.interactions, hashes).map((stale) => [stale.component, stale]),
  );
}

/** The component an interaction belongs to. */
const componentOf = (interaction: Interaction): string =>
  interaction.component ?? componentOfKey(interaction.key);

/**
 * The recorded model calls of one test: agents, judges, compaction (`chat`) and every router,
 * guard decision, Jev included (`decision`), every judge's `decide` on a decision model (`decide`), each under its script key
 * (`agent:<name>`, `judge:<name>`, `router:<name>`, `compaction:<name>`) and request hash. Replay
 * returns the n-th recording of an equal request in order; a component changed since it was
 * recorded is a `StaleCassetteError` (#395 PR 4), anything else unrecorded a
 * `CassetteMissingError` (with the closest recording's field diff, #1622) — both reported through `report`,
 * so the test fails even when the run swallows them. `RECORD_STALE` replays the rest and records the
 * stale components' calls anew; `UPDATE_MISSING` replays what is recorded, keeps every recording the run
 * does not visit and records only the requests the cassette has none for; `targets` of either records
 * the named components anew whatever their hashes.
 */
export class Cassette {
  readonly #used = new Map<string, number>();

  private constructor(
    readonly file: string,
    private readonly mode: CassetteMode,
    private readonly interactions: Interaction[],
    private readonly hashes: CassetteHashes,
    private readonly stale: ReadonlyMap<string, StaleComponent>,
    private readonly report: (failure: Error) => Error,
  ) {}

  /** The cassette in `file` as `content`, the `targets` components' recordings dropped. */
  static #selective(
    file: string,
    mode: CassetteMode.RecordStale | CassetteMode.UpdateMissing,
    content: CassetteContent,
    hashes: CassetteHashes,
    report: (failure: Error) => Error,
    targets: ReadonlySet<string>,
  ): Cassette {
    const stale = staleOf(content, hashes);
    // a targeted component is recorded anew, so it is no stale one to refuse
    for (const target of targets) stale.delete(target);
    const dropped = (interaction: Interaction): boolean =>
      targets.has(componentOf(interaction)) ||
      (mode === CassetteMode.RecordStale && stale.has(componentOf(interaction)));
    const kept = content.interactions.filter((interaction) => !dropped(interaction));
    return new Cassette(file, mode, kept, hashes, stale, report);
  }

  /** Replays `file`; a missing or unreadable cassette fails here, before the test runs. */
  static replaying(
    file: string,
    hashes: CassetteHashes,
    report: (failure: Error) => Error,
  ): Cassette {
    const content = readCassette(file);
    const stale = staleOf(content, hashes);
    return new Cassette(file, CassetteMode.Replay, content.interactions, hashes, stale, report);
  }

  /** Records into `file` from scratch, writing it after every call. */
  static recording(file: string, hashes: CassetteHashes): Cassette {
    return new Cassette(file, CassetteMode.Record, [], hashes, new Map(), (failure) => failure);
  }

  /**
   * Replays `file` but records the calls of its stale components anew (`VcrMode.RecordStale`):
   * their old recordings are dropped, the others kept as they are. `targets` (component names)
   * are recorded anew too, stale or not (#1622).
   */
  static recordingStale(
    file: string,
    hashes: CassetteHashes,
    report: (failure: Error) => Error,
    targets: ReadonlySet<string> = new Set(),
  ): Cassette {
    return Cassette.#selective(
      file,
      CassetteMode.RecordStale,
      readCassette(file),
      hashes,
      report,
      targets,
    );
  }

  /**
   * `VcrMode.UpdateMissing` (#1622): replays every recording of a component that did not change, keeps
   * all of them in the file whether this run visits them or not, and records the requests none answers.
   * A stale component is refused (`StaleCassetteError`) unless it is one of `targets`, which are recorded
   * anew. No cassette yet: everything is recorded.
   */
  static updatingMissing(
    file: string,
    hashes: CassetteHashes,
    report: (failure: Error) => Error,
    targets: ReadonlySet<string> = new Set(),
  ): Cassette {
    const content: CassetteContent = fs.existsSync(file)
      ? readCassette(file)
      : { version: CASSETTE_VERSION, interactions: [] };
    return Cassette.#selective(file, CassetteMode.UpdateMissing, content, hashes, report, targets);
  }

  /**
   * Whether a call under `key` with this `request` goes to the real model and is recorded: every one
   * while recording; under `RecordStale`, those of a stale component, and those of a component kept
   * as it was recorded whose request shifted because a stale upstream was recorded anew — no
   * recording of it is left to replay.
   */
  records(key: string, request: string): boolean {
    if (this.mode === CassetteMode.Record) return true;
    if (this.mode === CassetteMode.UpdateMissing)
      // a stale component's call is refused by the take, not recorded over what its other recordings say
      return !this.stale.has(componentOfKey(key)) && !this.#hasUnused(key, request);
    if (this.mode !== CassetteMode.RecordStale) return false;
    return this.stale.has(componentOfKey(key)) || !this.#hasUnused(key, request);
  }

  /** `summary` is what the request was: a miss shows how it differs from the closest recording (#1622). */
  chat(key: string, request: string, summary?: RecordedRequestSummary): StoredReply {
    const found = this.#take("chat", key, request, summary);
    if (found?.kind !== "chat") throw this.report(missingOf(this.#site("chat", key, summary)));
    return found.reply;
  }

  decision(key: string, request: string, summary?: RecordedRequestSummary): RouteOutcome {
    const found = this.#take("decision", key, request, summary);
    if (found?.kind !== "decision")
      throw this.report(missingOf(this.#site("decision", key, summary)));
    return found.outcome;
  }

  /** A judge's `judgeModel.decide` (a decision model's answers and cost). */
  decide(key: string, request: string, summary?: RecordedRequestSummary): DecisionOutcome {
    const found = this.#take("decide", key, request, summary);
    if (found?.kind !== "decide") throw this.report(missingOf(this.#site("decide", key, summary)));
    return found.outcome;
  }

  /**
   * A decision over a feature set (#1703) that no recording answers: when a recorded decision of the same
   * caller asked a feature whose version has changed since, that call is stale — `StaleCassetteError`
   * naming the features. A call over other features, or over unchanged ones, is only missing.
   */
  assertFeaturesCurrent(key: string, request: string, features: FeatureHashes | undefined): void {
    if (features === undefined || this.mode === CassetteMode.RecordStale) return;
    const recorded = this.interactions.filter((i) => i.kind === "decide" && i.key === key);
    if (recorded.some((i) => i.request === request)) return;
    const changed = new Set(
      recorded.flatMap((i) =>
        Object.entries(i.features ?? {})
          .filter(([id, hash]) => Object.hasOwn(features, id) && features[id] !== hash)
          .map(([id]) => id),
      ),
    );
    if (changed.size === 0) return;
    throw this.report(
      new StaleCassetteError({
        file: this.file,
        component: componentOfKey(key),
        changes: [CassetteChange.Feature],
        features: [...changed].sort(),
      }),
    );
  }

  /** An embeddings batch (#1519): its vectors and the spend recorded with it, replayed with no network. */
  embed(key: string, request: string, summary?: RecordedRequestSummary): StoredEmbedding {
    const found = this.#take("embed", key, request, summary);
    if (found?.kind !== "embed") throw this.report(missingOf(this.#site("embed", key, summary)));
    return found.outcome;
  }

  /** Keeps a call with its component's current hashes and writes the cassette (version 2). */
  record(call: RecordedCall): void {
    const interaction: Interaction = { ...call, ...this.hashes.of(call.key) };
    this.interactions.push(interaction);
    // a call recorded now is a call made: the next equal request takes the next recording, as a replay's does
    const id = `${call.kind} ${call.key} ${call.request}`;
    this.#used.set(id, (this.#used.get(id) ?? 0) + 1);
    writeCassette(this.file, this.interactions);
  }

  /** Whether a recording of this request is left that no call of this test has taken. */
  #hasUnused(key: string, request: string): boolean {
    const kinds = ["chat", "decision", "decide", "embed"] as const;
    const recorded = this.interactions.filter((i) => i.key === key && i.request === request).length;
    const taken = kinds.reduce(
      (sum, kind) => sum + (this.#used.get(`${kind} ${key} ${request}`) ?? 0),
      0,
    );
    return recorded > taken;
  }

  #take(
    kind: Interaction["kind"],
    key: string,
    request: string,
    summary: RecordedRequestSummary | undefined,
  ): Interaction | undefined {
    const stale = this.stale.get(componentOfKey(key));
    if (
      stale !== undefined &&
      (this.mode === CassetteMode.Replay || this.mode === CassetteMode.UpdateMissing)
    ) {
      throw this.report(
        new StaleCassetteError({
          file: this.file,
          component: stale.component,
          changes: stale.changes,
          cassetteDiff: cassetteDiffOf({
            ...this.#site(kind, key, summary),
            staleChanges: stale.changes,
          }),
        }),
      );
    }
    const id = `${kind} ${key} ${request}`;
    const n = this.#used.get(id) ?? 0;
    this.#used.set(id, n + 1);
    return this.interactions.filter(
      (i) => i.kind === kind && i.key === key && i.request === request,
    )[n];
  }

  /** What a miss or a stale call is compared with: this cassette's interactions and the request. */
  #site(kind: Interaction["kind"], key: string, actual: RecordedRequestSummary | undefined) {
    return { file: this.file, key, kind, actual, interactions: this.interactions };
  }
}
