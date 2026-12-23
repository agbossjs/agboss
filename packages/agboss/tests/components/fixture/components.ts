import { McpTransport } from "../../../src/config/mcp-server-config.js";
import { file } from "../../../src/components/file.js";

import {
  Agent,
  Workflow,
  Injectable,
  InjectionToken,
  provide,
  DecisionModel,
  Tool,
  Ttl,
} from "../../../src/index.js";
import { McpServer, McpServerClient } from "../../../src/mcp/index.js";
import { Text } from "../../../src/dto/index.js";
import { testConfig, testDefaults } from "../../helpers.js";
import { starOf } from "../../fixtures/test-flow/star.js";
import { Reasoning, ReasoningEffort } from "../../../src/models/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days } from "../../../src/units/index.js";

export const GREETING = new InjectionToken<string>("GREETING");

@Injectable({ deps: [GREETING, DecisionModel] })
export class Greeter {
  constructor(
    readonly greeting: string,
    readonly decisions: DecisionModel,
  ) {}
  greet(name: string): string {
    return `${this.greeting}, ${name}`;
  }
}

export class Person {
  @Text({ prompt: "who to greet" })
  name!: string;
}

export class Greeting {
  @Text()
  text!: string;
}

@Tool({
  name: "greet-tool",
  description: "Greets a person.",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: Person,
  output: Greeting,
  deps: [Greeter],
})
export class GreetTool {
  constructor(private readonly greeter: Greeter) {}
  execute(input: Person): Promise<Greeting> {
    return Promise.resolve({ text: this.greeter.greet(input.name) });
  }
}

class FileRead {
  @Text()
  path!: string;
}

class FileContent {
  @Text()
  text!: string;
}

const filesTools = { read: { input: FileRead, output: FileContent } };

@McpServer({
  name: "files",
  transport: McpTransport.Stdio,
  command: "files-server",
  tools: filesTools,
})
export class FilesServer extends McpServerClient<typeof filesTools> {}

@Tool({
  name: "read-file-tool",
  description: "Read a file.",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: FileRead,
  output: FileContent,
  deps: [FilesServer],
})
export class ReadFile {
  constructor(private readonly files: FilesServer) {}

  execute(file: FileRead): Promise<FileContent> {
    return this.files.call("read", file);
  }
}

@Agent({
  name: "greeter-agent",
  description: "Greets people",
  model: "test/alpha",
  reasoning: Reasoning.on({ effort: ReasoningEffort.Low, budget: { tokens: 2000 } }),
  tools: [GreetTool, ReadFile],
  prompt: "./greeter.prompt.md",
  promptVariables: { language: "Hebrew" },
})
export class GreeterAgent {}

@Workflow({
  name: "greetings-workflow",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: testDefaults,
  flow: starOf(GreeterAgent),
  providers: [Greeter, provide(GREETING, "Shalom")],
})
export class Greetings {}
