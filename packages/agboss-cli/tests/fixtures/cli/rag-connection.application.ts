// `agboss check` and `agboss rag index` fixture: a knowledge base over a connection whose settings are a
// named token, listed once for the whole application (`@Application({ providers })`), as a store package's
// `Connection.providers({ url: secret("…") })` gives them
import {
  Agent,
  Application,
  Clock,
  Injectable,
  InjectionToken,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  defineEnv,
  inline,
  provide,
  secret,
  type InferEnv,
} from "../../../../agboss/src/index.js";
import { PlainTextDto, WorkflowStartTextDto } from "../../../../agboss/src/dto/index.js";
import {
  Rag,
  RagScope,
  RagSource,
  type RagIndexReport,
  type RagRetrieval,
} from "../../../../agboss/src/rag/index.js";
import { TEST_BUDGETS } from "../../../../agboss/tests/flow/fixtures/budgets.js";
import { onStart } from "../../../../agboss/tests/helpers/flow.js";
import { testDefaults } from "../../../../agboss/tests/helpers.js";
import { days } from "@agboss/core/units";
import { TestModelProvider } from "../../../../agboss/src/testing/test-model-provider.js";

interface ArchiveSettings {
  readonly url: { reveal(): string };
}

const ARCHIVE_SETTINGS = new InjectionToken<ArchiveSettings>("ARCHIVE_SETTINGS");
const archiveEnv = defineEnv({ url: secret("ARCHIVE_URL") });

@Injectable({ deps: [archiveEnv] })
export class ArchiveSettingsOfEnv implements ArchiveSettings {
  readonly url;
  constructor(env: InferEnv<typeof archiveEnv>) {
    this.url = env.url;
  }
}

@Injectable({ deps: [ARCHIVE_SETTINGS, Clock], effect: "reads" })
export class ArchiveConnection {
  constructor(
    private readonly settings: ArchiveSettings,
    private readonly clock: Clock,
  ) {}

  /** How many documents the archive has: here, the length of its address — asked at a time, as a signed request is. */
  count(): number {
    return this.clock.now().getTime() > 0 ? this.settings.url.reveal().length : 0;
  }
}

@Rag({
  name: "archive-rag",
  description: "The archive",
  scope: RagScope.Shared,
  topK: 2,
  deps: [ArchiveConnection],
})
export class ArchiveRag extends RagSource {
  constructor(private readonly connection: ArchiveConnection) {
    super();
  }

  protected override retrieve(): RagRetrieval {
    return { results: [] };
  }

  protected override isEmpty(): boolean {
    return false;
  }

  protected override index(): RagIndexReport {
    return { documents: this.connection.count(), chunks: 1, skipped: 0 };
  }
}

@Agent({
  name: "archive-agent",
  description: "Reads the archive",
  prompt: inline("Read."),
  model: "test/alpha",
  input: { question: WorkflowStartTextDto },
  output: PlainTextDto,
  rag: [ArchiveRag],
})
export class ArchiveAgent {}

@WorkflowStart({
  name: "archive-workflow-start",
  description: "A question",
  input: WorkflowStartTextDto,
})
export class ArchiveStart {}

@WorkflowFinish({
  name: "archive-workflow-finish",
  description: "The answer",
  output: PlainTextDto,
})
export class ArchiveFinish {}

@Workflow({
  name: "archive-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: testDefaults,
  flow: [onStart(ArchiveStart).toAgent(ArchiveAgent).toFinish(ArchiveFinish)],
})
export class ArchiveWorkflow {}

@Application({
  modelProvider: TestModelProvider,
  name: "archive-application",
  version: "1.0.0",
  workflows: [ArchiveWorkflow],
  providers: [provide(ARCHIVE_SETTINGS, ArchiveSettingsOfEnv), ArchiveConnection],
  budgets: TEST_BUDGETS,
})
export class ArchiveApplication {}
