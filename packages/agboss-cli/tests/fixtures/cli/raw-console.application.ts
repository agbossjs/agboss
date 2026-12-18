// `agboss check` fixture (#1610): a service that writes to the global console through a helper module,
// and three that may: one with its own `console`, a logger class and one marked @AllowAmbientEffects.
// Imports the framework as a project does.
import { AllowAmbientEffects, Application, Injectable, Logger, type LogEntry } from "@agboss/core";
import { TestModelProvider } from "../../../../agboss/src/testing/test-model-provider.js";
import { TEST_BUDGETS } from "../../../../agboss/tests/flow/fixtures/budgets.js";
import { shout } from "./raw-console-helper.js";
import { TestWorkflow } from "../../../../agboss/tests/fixtures/test-workflow/test.workflow.js";

export { TestWorkflow };

const out = console;

/** Writes to the console, through a helper it imports. */
@Injectable({ effect: "pure" })
export class Noisy {
  tell(text: string): void {
    shout(text);
  }
}

/** A `console` of its own: nothing global is written. */
@Injectable({ effect: "pure" })
export class Quiet {
  tell(text: string): string[] {
    const lines: string[] = [];
    const console = { log: (line: string): number => lines.push(line) };
    console.log(text);
    return lines;
  }
}

/** A logger is where the line is finally written. */
@Injectable({ effect: "pure" })
export class StderrLogger extends Logger {
  write(entry: LogEntry): void {
    out.error(entry.message);
  }
}

/** Says so on purpose. */
@AllowAmbientEffects({ reason: "a startup banner for the operator's terminal" })
@Injectable({ effect: "pure" })
export class Banner {
  show(): void {
    out.log("started");
  }
}

@Application({
  modelProvider: TestModelProvider,
  name: "raw-console-application",
  version: "1.0.0",
  workflows: [TestWorkflow],
  services: [Noisy, Quiet, Banner],
  providers: [StderrLogger],
  budgets: TEST_BUDGETS,
})
export class RawConsoleApplication {}
