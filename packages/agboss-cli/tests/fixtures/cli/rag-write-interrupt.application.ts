// `agboss rag index` interrupted in its write phase (#891 D1): a real SqliteFtsRagSource over the folder and file the test names
import { DatabaseSync } from "node:sqlite";
import { Agent, Application, Workflow, inline, Ttl } from "../../../../agboss/src/index.js";
import {
  Rag,
  RagScope,
  SqliteFtsRagSource,
  type RagIndexOptions,
  type RagIndexReport,
} from "../../../../agboss/src/rag/index.js";
import { TEST_BUDGETS } from "../../../../agboss/tests/flow/fixtures/budgets.js";
import { starOf } from "../../../../agboss/tests/fixtures/test-flow/star.js";
import { testConfig, testDefaults } from "../../../../agboss/tests/helpers.js";
import { TestModelProvider } from "../../../../agboss/src/testing/test-model-provider.js";
import { days } from "@agboss/core/units";

@Rag({
  name: "write-rag",
  description: "A real index over the folder the test fills",
  scope: RagScope.Shared,
  topK: 2,
})
export class WriteRag extends SqliteFtsRagSource {
  constructor() {
    super({
      directory: process.env.RAG_WRITE_FOLDER ?? "",
      path: process.env.RAG_WRITE_SQLITE ?? "",
    });
  }

  /**
   * The write phase interrupted by a real SIGINT sent from inside the process at the first slice
   * boundary where the write lock is held: the process sees its own lock, so no outside timing
   * decides whether the signal lands before the commit.
   */
  protected override async index(options: RagIndexOptions): Promise<RagIndexReport> {
    const sqlitePath = process.env.RAG_WRITE_SQLITE ?? "";
    let stop = false;
    const watch = async (): Promise<void> => {
      while (!stop) {
        if (writing(sqlitePath)) {
          process.kill(process.pid, "SIGINT");
          return;
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    };
    const watching = watch();
    try {
      return await super.index(options);
    } finally {
      stop = true;
      await watching;
    }
  }
}

/** The write lock is held by another connection: it cannot begin a write now. */
function writing(sqlitePath: string): boolean {
  const probe = new DatabaseSync(sqlitePath);
  try {
    probe.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE; ROLLBACK");
    return false;
  } catch {
    return true;
  } finally {
    probe.close();
  }
}

@Agent({
  name: "write-reader-agent",
  description: "Reads the knowledge base",
  prompt: inline("Read."),
  model: "test/alpha",
  rag: [WriteRag],
})
export class WriteReaderAgent {}

@Workflow({
  name: "write-notes-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: testDefaults,
  flow: starOf(WriteReaderAgent),
})
export class WriteNotesWorkflow {}

@Application({
  modelProvider: TestModelProvider,
  name: "write-notes-application",
  version: "1.0.0",
  workflows: [WriteNotesWorkflow],
  budgets: TEST_BUDGETS,
})
export class WriteNotesApplication {}
