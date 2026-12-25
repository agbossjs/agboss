import { createContainer, type Container } from "../components/container/container.js";
import type { Class } from "../components/injection.js";
import { InMemoryDatabase } from "../infrastructure/in-memory-database.js";
import { CostLedgerRepository } from "../infrastructure/cost-ledger.repository.js";
import { ExecutionRecordRepository } from "../infrastructure/execution-record-contract.js";
import { FileRepository, isInlineFileStore } from "../infrastructure/file.repository.js";
import { FileRedactor } from "../files/file-redactor.js";
import { FileTranscriber } from "../files/file-transcriber.js";
import { RateLimitRepository } from "../infrastructure/rate-limit.repository.js";
import type { BuildOptions } from "../app/app-deps.js";
import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import type { Clock } from "../infrastructure/clock.js";
import type { DryRunScope, OverlayHost } from "../app/dry-run-scope.js";
import { ReadThroughFileRepository } from "../app/dry-run-file-stores.js";
import { ReadThroughRecordRepository } from "../app/dry-run-stores.js";
import type { StoreBounds } from "../app/store-bounds.js";
import {
  applicationContainerOf,
  type ApplicationContainerSources,
} from "./application-container.js";
import type { AssembledApplication } from "./assemble.js";
import type { InstanceSeams } from "./instance-seams.js";
import { oldLeasesLapsed, sourcesOf } from "./instance-sources.js";

/**
 * Where an application instance answers a dry run (#1620, ADR-0046): the stores of the run, made on
 * its first ask from the application's own sources with no provider listed — every contract in
 * memory, one `InMemoryDatabase` for the whole run — and dropped with it. Two contracts the run
 * keeps live, because the money is real: the cost ledger and the rate limits (so `@Budget`s and the
 * providers' limits count a dry run's model and embedding calls); the two file transformers call a
 * model and keep nothing.
 */

/** What a dry run never touches an overlay of: spend is real, and these keep no rows. */
const LIVE: ReadonlySet<Class> = new Set<Class>([
  CostLedgerRepository,
  RateLimitRepository,
  FileTranscriber,
  FileRedactor,
]);

/** What an application instance gives its dry runs. */
export interface DryRunHost {
  /** The instance's store bounds: a dry run belongs to this one instance. */
  readonly owner: StoreBounds;
  readonly overlays: OverlayHost;
}

/** The dry-run host of an instance whose container was built from `sources`. */
export function dryRunHostOf(sources: ApplicationContainerSources, owner: StoreBounds): DryRunHost {
  const containers = new WeakMap<DryRunScope, Container>();
  const containerOf = (run: DryRunScope): Container => {
    const known = containers.get(run);
    if (known !== undefined) return known;
    // every contract by its built-in default, in memory; the instance's clock and ids, never its listed stores
    const application = applicationContainerOf({
      ...sources,
      modules: [],
      storage: undefined,
      instances: undefined,
      database: new InMemoryDatabase(),
    });
    const container = createContainer({ modules: [], core: new Map() }, { application });
    containers.set(run, container);
    return container;
  };
  return {
    owner,
    overlays: {
      overlayOf: (contract, production, run) => {
        if (LIVE.has(contract)) return undefined;
        if (contract === FileRepository && isInlineFileStore(production as FileRepository))
          return undefined;
        const fresh = containerOf(run).get(contract) as object;
        if (contract === ExecutionRecordRepository)
          return new ReadThroughRecordRepository(
            production as ExecutionRecordRepository,
            fresh as ExecutionRecordRepository,
          );
        if (contract === FileRepository)
          return new ReadThroughFileRepository(production as FileRepository);
        return fresh;
      },
    },
  };
}

/** The application's container: one per instance, over the sources of its contexts and the seams. */
export async function sharedOf(
  assembled: AssembledApplication,
  options: BuildOptions,
  seams: InstanceSeams,
  parts: {
    readonly clock: Clock;
    readonly contexts: RuntimeContexts;
    readonly processEnv: NodeJS.ProcessEnv;
    readonly onCreate: (instance: unknown) => void;
  },
): Promise<{
  readonly shared: ReturnType<typeof applicationContainerOf>;
  readonly dryRun: DryRunHost | undefined;
}> {
  const { clock, contexts, processEnv, onCreate } = parts;
  const sources = sourcesOf(assembled, { clock, contexts, seams, processEnv });
  const { database, reused: instances, quiet, storeClock } = seams;
  const own = {
    ...sources,
    ...{ database, instances, quiet, storeClock, businessClock: seams.businessClock },
    ...{ outboundMasking: assembled.outboundMasking, bounds: seams.host?.bounds },
  };
  await oldLeasesLapsed(own);
  const shared = applicationContainerOf(own, { ...options.container, onCreate });
  // #1620: a dry run of this instance is answered by overlays of its stores, over the same clock and ids
  const { bounds } = shared;
  if (bounds === undefined) return { shared, dryRun: undefined };
  bounds.routesDryRun = true;
  return {
    shared,
    dryRun: dryRunHostOf({ ...own, instances: undefined, database: undefined }, bounds),
  };
}
