import { vi } from "vitest";
import { applicationOf } from "../../../src/application/assemble.js";
import { buildApplication } from "../../../src/application/create-app.js";
import type { ExecutionOutput } from "../../../src/app/types.js";
import type { Class } from "../../../src/components/injection.js";
import { providerKindsOf } from "../../../src/models/resolution.js";
import { branchSchedulerOf } from "../../../src/testing/branch-scheduler.js";
import type { TestConcurrency } from "../../../src/testing/concurrency/test-concurrency.js";
import { SequentialIdGenerator } from "../../../src/testing/id-generator.js";
import { McpStubs, stubbedMcpConnect } from "../../../src/testing/mcp-stubs.js";
import { createScriptedGateway } from "../../../src/testing/scripted-gateway.js";
import { ScriptBook } from "../../../src/testing/script-book.js";
import { Cassette } from "../../../src/testing/vcr-cassette.js";
import { cassetteHashesOf, type CassetteHashes } from "../../../src/testing/vcr-hashes.js";
import { vcrGateway } from "../../../src/testing/vcr.js";
import { execute } from "../../helpers/flow.js";

/** How a recording opens its cassette: from scratch by default; `updatingMissing`, `recordingStale` with targets too. */
export type Opener = (file: string, hashes: CassetteHashes) => Cassette;

export const fromScratch: Opener = (file, hashes) => Cassette.recording(file, hashes);

/** What a recorded run left: its output and how many calls went to the (scripted) real models. */
export interface Recorded {
  readonly output: ExecutionOutput;
  /** Calls the real models answered: the interactions the run recorded. */
  readonly recorded: number;
}

/**
 * Runs `start` of `application` into `file` the way `vcr: { mode }` records, the scripted models
 * standing in for the real providers (no key here), on the branch schedule given.
 */
export async function recordRun(
  { application, start, input }: { application: Class; start: Class; input: unknown },
  file: string,
  script: (book: ScriptBook) => void,
  options: { readonly open?: Opener; readonly concurrency?: TestConcurrency } = {},
): Promise<Recorded> {
  const book = new ScriptBook();
  script(book);
  const assembled = await applicationOf(application);
  const cassette = (options.open ?? fromScratch)(file, cassetteHashesOf(assembled.workflows));
  const record = vi.spyOn(cassette, "record");
  const kinds = providerKindsOf(assembled.workflows.flatMap((workflow) => workflow.modelProviders));
  const { app } = await buildApplication(
    assembled,
    {
      processEnv: {},
      gateway: vcrGateway(cassette, () => createScriptedGateway(book, undefined, kinds), kinds),
      connectMcp: stubbedMcpConnect(new McpStubs(book), new Map(), new Set()),
      ...branchSchedulerOf(options.concurrency, book),
    },
    { idGenerator: new SequentialIdGenerator() },
  );
  try {
    const output = await execute(app, start, input);
    return { output, recorded: record.mock.calls.length };
  } finally {
    await app.close();
  }
}
