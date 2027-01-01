import { assertOutsideRunOnce } from "../app/idempotency-scope.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import { liveSeam } from "../app/dry-run-registry.js";
import type { ExecutionContext } from "../flow/context/execution-context.js";
import { ExecutionContextUnavailableError } from "../flow/context/errors.js";
import { currentFrame, type Frame } from "../flow/context/frame.js";
import { SpendOutsideStepError } from "../components/spend-recorder.js";
import type { RagSearchResultsDto } from "./dto.js";
import { searchFieldOf } from "./search-identity.js";
import { retrievalRecordsOf } from "./retrieval-spend.js";
import type { RagSearchReport } from "../flow/runtime/rag-calls.js";
import type {
  KnowledgeRetrieval,
  RagArmRetrievals,
  RagDeleteOptions,
  RagEmptyOptions,
  RagIndexOptions,
  RagIndexReport,
  RagRetrieval,
  RagRetrieveOptions,
  RagSearchOptions,
} from "./types.js";

/** What the core wires into a source it created: the retrieval pipeline of its `@Rag` (internal). */
export interface RagRuntime {
  readonly name: string;
  readonly topK: number;
  /** How it retrieves, for its searches' records (#1551); absent: lexical, declared by nothing. */
  readonly retrieval?: Pick<RagSearchReport, "retrievalMode" | "fusion">;
  readonly retrieve: (
    query: string,
    options: { readonly topK: number; readonly signal: AbortSignal; readonly filter?: unknown },
  ) => Promise<KnowledgeRetrieval>;
}

const runtimes = new WeakMap<object, RagRuntime>();

/** The step's or tool call's frame a search runs in; none, or an ended one, is `context.unavailable`. */
function openFrameOf(name: string): Frame {
  const frame = currentFrame();
  if (frame === undefined)
    throw ExecutionContextUnavailableError.outside({
      consumer: `@Rag ${name}`,
      field: "executionContext",
    });
  if (frame.isClosed())
    throw ExecutionContextUnavailableError.ended(frame.step, frame.execution.executionId);
  return frame;
}

/**
 * A search's spend into the frame's call, each record under its own caller. A paid search with no
 * frame to report to fails closed: its money is never lost, nor the search free.
 */
function reportSpend(frame: Frame, name: string, retrieval: KnowledgeRetrieval): void {
  const records = retrievalRecordsOf(name, retrieval);
  if (records.length === 0) return;
  const report = frame.services.reportUsage;
  if (report === undefined)
    throw new SpendOutsideStepError({
      message: `[spend.outside-step] @Rag ${name} made a paid search outside a step or a tool call — search while the step (or the tool call) runs`,
    });
  for (const record of records) report(record);
}

/** The core binds a source's pipeline when its container creates it (internal). */
export const bindRagRuntime = (source: object, runtime: RagRuntime): void => {
  runtimes.set(source, runtime);
};

/** Whether `value` is a source the core wired (internal). */
export const ragRuntimeOf = (source: object): RagRuntime | undefined => runtimes.get(source);

/**
 * A knowledge base: `@Rag({ name, description, scope, topK })` on a class that extends `RagSource`
 * and implements `retrieve`. Agents list it in `rag: [...]` (its passages come before the first
 * model call); a `@Tool` or `@Action` injects it (`deps: [MyRag]`) and calls `search(query)`.
 *
 * `retrieve` is protected on purpose: `search` is the only way in, and it runs the pipeline —
 * scope resolution (a query never reads another scope's passages), reranking, PII policies,
 * spend and tokens into the budgets, tracing.
 */
export abstract class RagSource<TFilter = never> {
  /** The scope's passages of `query`: `options.topK` of them, from `options.scopeId`'s scope only. */
  protected abstract retrieve(
    query: string,
    options: RagRetrieveOptions<TFilter>,
  ): RagRetrieval | Promise<RagRetrieval>;

  /**
   * Optional (#1551): the two arms of a hybrid retrieval — a lexical one and a dense one, each `options.topK`
   * (the policy's `candidatesPerArm`) of the scope's passages — for the core to fuse with `fuseRetrievals`. A
   * source whose `capabilities.nativeFusion` covers the `@Rag`'s fusion runs it in `retrieve` instead.
   */
  protected retrieveArms?(
    query: string,
    options: RagRetrieveOptions<TFilter>,
  ): RagArmRetrievals | Promise<RagArmRetrievals>;

  /** Optional: build or update one scope's index (`agboss rag index --scope <id>`). */
  protected index?(options: RagIndexOptions): RagIndexReport | Promise<RagIndexReport>;

  /**
   * Whether the scope's index holds no documents a search with `options.retrieval` could ever find (with a dense arm,
   * no vectors either). Asked only after a search that found nothing, so that "never loaded" fails the step
   * (`@Rag({ onEmptyIndex })`) and "no match" does not. A cheap existence check, by the same scope key as `retrieve`
   * and without the search's filter. Required of a source with an `index` (`[rag.empty-check-missing]`); a source with
   * neither (a search API) keeps no index the framework can call empty.
   */
  protected isEmpty?(options: RagEmptyOptions): boolean | Promise<boolean>;

  /**
   * Optional: delete the passages of one scope of a tenant, or of every scope of it, and answer how many went
   * (`app.eraseData`, #1471). A source of a `Tenant`, `Owner` or `Custom` scope that keeps passages and has
   * none fails an erasure closed: the request is refused before anything changes.
   */
  protected deleteScope?(options: RagDeleteOptions): number | Promise<number>;

  /** The scope's id of the current call: required by a `@Rag` with `scope: RagScope.Custom`. */
  resolveScope?(context: ExecutionContext): string;

  /**
   * Optional: an identity of the data this source serves, equal exactly when the passages it can
   * answer with are (#863): a digest of the documents, a corpus revision. An eval replay cache keys
   * a step that retrieves from the source on it. A source with neither this nor `@Rag({ version })`
   * is an unpinned external dependency: its steps are never replayed. `SqliteFtsRagSource` has one.
   */
  fingerprint?(): Promise<string>;

  /**
   * Searches this knowledge base through the framework's pipeline: inside a tool call or a step.
   * `options.topK` is this call's count (default `@Rag({ topK })`), `options.filter` goes to
   * `retrieve` as it is. The spend and tokens of the retrieval (and the reranker's) join the call's.
   * Refused inside `Idempotency.runOnce` (`IdempotencyError.ExternalCallInTransaction`), whatever the
   * source, a local index too: search before it.
   */
  async search(query: string, options?: RagSearchOptions<TFilter>): Promise<RagSearchResultsDto> {
    assertOutsideRunOnce(`${this.constructor.name}.search`);
    const runtime = runtimes.get(this);
    if (runtime === undefined)
      throw new ConfigError.Component({
        message: `[rag.unbound] ${this.constructor.name}.search() ran on an instance the application did not create — inject it (deps: [${this.constructor.name}]) instead of constructing it`,
      });
    const frame = openFrameOf(runtime.name);
    const retrieval = await runtime.retrieve(query, {
      topK: options?.topK ?? runtime.topK,
      signal: frame.execution.signal,
      ...(options?.filter === undefined ? {} : { filter: options.filter }),
    });
    reportSpend(frame, runtime.name, retrieval);
    frame.services.reportRetrieval?.({
      rag: runtime.name,
      query,
      results: retrieval.results,
      ...runtime.retrieval,
      ...searchFieldOf(retrieval),
    });
    return { results: retrieval.results };
  }
}

interface Sourced {
  retrieve(
    query: string,
    options: RagRetrieveOptions<unknown>,
  ): RagRetrieval | Promise<RagRetrieval>;
  index?(options: RagIndexOptions): RagIndexReport | Promise<RagIndexReport>;
  retrieveArms?(
    query: string,
    options: RagRetrieveOptions<unknown>,
  ): RagArmRetrievals | Promise<RagArmRetrievals>;
  deleteScope?(options: RagDeleteOptions): number | Promise<number>;
  isEmpty?(options: RagEmptyOptions): boolean | Promise<boolean>;
}

/** The core's way into a source's protected `retrieve` (internal). */
export async function retrieveOf(
  source: object,
  query: string,
  options: RagRetrieveOptions<unknown>,
): Promise<RagRetrieval> {
  return await (source as Sourced).retrieve(query, options);
}

/** The core's way into a source's protected `retrieveArms` (internal); a source without it fails closed. */
export async function retrieveArmsOf(
  source: object,
  query: string,
  options: RagRetrieveOptions<unknown>,
): Promise<RagArmRetrievals> {
  const sourced = source as Sourced;
  if (sourced.retrieveArms === undefined)
    throw new ConfigError.Component({
      message: `[rag.unsupported-capability] ${source.constructor.name} has no retrieveArms to fuse and no native fusion`,
    });
  return await sourced.retrieveArms(query, options);
}

/** The core's way into a source's protected `index`; `undefined` when it has none (internal). */
export async function indexOf(
  source: object,
  options: RagIndexOptions,
): Promise<RagIndexReport | undefined> {
  liveSeam("rag.write");
  const sourced = source as Sourced;
  return sourced.index === undefined ? undefined : await sourced.index(options);
}

/** Whether a source (or its class's prototype) keeps an index it builds itself (internal). */
export const hasIndex = (source: object): boolean =>
  typeof Reflect.get(source, "index") === "function";

/** Whether a source (or its class's prototype) can say that a scope's index holds nothing (internal). */
export const canTellEmpty = (source: object): boolean =>
  typeof Reflect.get(source, "isEmpty") === "function";

/** The core's way into a source's protected `isEmpty` (internal); a source that cannot tell is never empty. */
export async function isEmptyOf(source: object, options: RagEmptyOptions): Promise<boolean> {
  const sourced = source as Sourced;
  return sourced.isEmpty === undefined ? false : await sourced.isEmpty(options);
}

/** Whether the source can delete a scope's passages (internal). */
export const canDeleteScope = (source: object): boolean =>
  typeof Reflect.get(source, "deleteScope") === "function";

/** The core's way into a source's protected `deleteScope` (internal): how many passages went. */
export async function deleteScopeOf(source: object, options: RagDeleteOptions): Promise<number> {
  liveSeam("rag.write");
  const { deleteScope } = source as { deleteScope?: Sourced["deleteScope"] };
  return deleteScope === undefined ? 0 : await deleteScope.call(source, options);
}

/** Whether `value` is a source (internal): what the container binds a pipeline to. */
export const isRagSource = (value: unknown): value is RagSource => value instanceof RagSource;
