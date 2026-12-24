import {
  Action,
  Agent,
  DecidedBy,
  inline,
  Router,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../../src/index.js";
import { Application } from "../../../../src/application/application.js";
import type { Class } from "../../../../src/components/injection.js";
import { FileDto, Nested, Text, WorkflowFinishTextDto } from "../../../../src/dto/index.js";
import type { DtoClass } from "../../../../src/dto/types.js";
import { FilePolicy } from "../../../../src/files/file-policy.js";
import { FileView, ModelFiles } from "../../../../src/files/model-files.js";
import { InMemoryFileRepository } from "../../../../src/infrastructure/in-memory-file.repository.js";
import { TestModelProvider } from "../../../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../../../src/units/index.js";
import { BundleDto } from "../../../files/reader.factory.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { onStart, toAgent } from "../../../helpers/flow.js";
import { Window5Memory } from "../../../helpers/window-memory.js";

/** #1625: agents that read the files of one DTO, each files of its own type: a router that chooses one, or one after the other. */

class SummaryDto {
  @Text() summary!: string;
}

interface ReaderShape {
  readonly input?: Readonly<Record<string, DtoClass>>;
  readonly output?: DtoClass;
}

const reader = (name: string, mediaType: string, { input, output }: ReaderShape = {}): Class => {
  @Agent({
    name,
    description: "Reads the bundle",
    prompt: inline("Read the files."),
    model: "local/reader",
    input: input ?? { bundle: BundleDto },
    ...(output === undefined ? {} : { output }),
    files: ModelFiles.of({ views: [FileView.Original], allowedMediaTypes: [mediaType] }),
  })
  class ReaderAgent {}
  return ReaderAgent;
};

export const PdfAgent = reader("routed-pdf-agent", "application/pdf");
export const CsvAgent = reader("routed-csv-agent", "text/csv");

@WorkflowStart({ name: "routed-workflow-start", description: "A bundle", input: BundleDto })
class RoutedStart {}

@WorkflowFinish({
  name: "routed-workflow-finish",
  description: "The reading",
  output: WorkflowFinishTextDto,
})
class RoutedFinish {}

@Router({
  name: "routed-type-router",
  description: "By the type of the document",
  decidedBy: DecidedBy.Code,
  input: { bundle: BundleDto },
  routes: [PdfAgent, CsvAgent],
})
export class TypeRouter {
  route({ bundle }: { readonly bundle: BundleDto }): unknown {
    return bundle.document.mediaType === "application/pdf" ? PdfAgent : CsvAgent;
  }
}

type WorkflowOptions = Parameters<typeof Workflow>[0];

/** The application of one workflow with `flow`. */
const applicationOf = (name: string, flow: WorkflowOptions["flow"]): Class => {
  @FilePolicy({ ttl: hours(24), name: `${name}-file-policy` })
  class RoutedFilePolicy {}

  @Workflow({
    name: `${name}-workflow`,
    modelProvider: TestModelProvider,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    memory: Window5Memory,
    filePolicy: RoutedFilePolicy,
    flow,
    defaults: {
      actions: { timeout: seconds(30) },
      models: { maxTokens: 1000, temperature: 0 },
    },
  })
  class RoutedWorkflow {}

  @Application({
    name: `${name}-application`,
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [RoutedWorkflow],
    providers: [InMemoryFileRepository],
    budgets: TEST_BUDGETS,
  })
  class RoutedApplication {}
  return RoutedApplication;
};

export const RoutedApplication = applicationOf("routed", [
  onStart(RoutedStart)
    .toRouter(TypeRouter)
    .onRoute(toAgent(PdfAgent).toFinish(RoutedFinish))
    .onRoute(toAgent(CsvAgent).toFinish(RoutedFinish)),
]);

const FirstAgent = reader("chained-pdf-agent", "application/pdf", { output: SummaryDto });
const SecondAgent = reader("chained-csv-agent", "text/csv", {
  input: { bundle: BundleDto, summary: SummaryDto },
});

/** No file goes through both: whatever comes in, one of the two refuses it. */
export const ChainedApplication = applicationOf("chained", [
  onStart(RoutedStart).toAgent(FirstAgent).toAgent(SecondAgent).toFinish(RoutedFinish),
]);

class ScanDto {
  @Nested(FileDto, { prompt: "the scan" })
  scan!: FileDto;
}

@Action({
  name: "crossed-scan-action",
  description: "Scans the bundle",
  input: { bundle: BundleDto },
  output: ScanDto,
  timeout: seconds(30),
  effect: "read-only",
})
class ScanAction {
  execute(): ScanDto {
    throw new Error("the fuzzer answers for it");
  }
}

const OneAgent = reader("crossed-bundle-agent", "application/pdf");
const BothAgent = reader("crossed-paired-agent", "text/csv", {
  input: { bundle: BundleDto, scan: ScanDto },
});
const OtherAgent = reader("crossed-scan-agent", "image/png", { input: { scan: ScanDto } });

@Router({
  name: "crossed-type-router",
  description: "By what is asked",
  decidedBy: DecidedBy.Code,
  input: { bundle: BundleDto },
  routes: [OneAgent, BothAgent, OtherAgent],
})
class CrossedRouter {
  route(): unknown {
    return OneAgent;
  }
}

/** One route's agent is the second reader of the bundle and the first of the scan. */
export const CrossedApplication = applicationOf("crossed", [
  onStart(RoutedStart)
    .toAction(ScanAction)
    .toRouter(CrossedRouter)
    .onRoute(toAgent(OneAgent).toFinish(RoutedFinish))
    .onRoute(toAgent(BothAgent).toFinish(RoutedFinish))
    .onRoute(toAgent(OtherAgent).toFinish(RoutedFinish)),
]);
