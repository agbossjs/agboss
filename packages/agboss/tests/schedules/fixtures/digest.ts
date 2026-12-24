import { IsoDateTime, Text, WorkflowFinishTextDto } from "../../../src/dto/index.js";
import {
  Agent,
  ScheduleTickDto,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  optional,
} from "../../../src/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days } from "../../../src/units/index.js";
import { onStart } from "../../helpers/flow.js";

/** #1615 — one workflow with a start of each shape a schedule can meet. */

export class TopicDto {
  @Text({ prompt: "what to write about" })
  readonly text!: string;
}

export class SinceDto {
  @IsoDateTime({ prompt: "from when", optional: true })
  readonly since?: string;
}

@WorkflowStart({ name: "tick-workflow-start", description: "A slot", input: ScheduleTickDto })
export class TickStart {}

@WorkflowStart({ name: "text-workflow-start", description: "A topic", input: TopicDto })
export class TextStart {}

/** Every field of its DTO may be absent. */
@WorkflowStart({ name: "optional-workflow-start", description: "Since when", input: SinceDto })
export class OptionalStart {}

/** A map whose one field may be absent. */
@WorkflowStart({
  name: "map-workflow-start",
  description: "Perhaps a topic",
  input: { topic: optional(TopicDto) },
})
export class MapStart {}

@Agent({
  name: "tick-agent",
  description: "Writes the digest",
  prompt: inline("Write."),
  model: "moonshotai/kimi-k2.6",
  input: { slot: ScheduleTickDto },
})
export class TickAgent {}

@Agent({
  name: "text-agent",
  description: "Writes the digest",
  prompt: inline("Write."),
  model: "moonshotai/kimi-k2.6",
  input: { topic: TopicDto },
})
export class TextAgent {}

@Agent({
  name: "optional-agent",
  description: "Writes the digest",
  prompt: inline("Write."),
  model: "moonshotai/kimi-k2.6",
  input: { since: SinceDto },
})
export class OptionalAgent {}

@Agent({
  name: "map-agent",
  description: "Writes the digest",
  prompt: inline("Write."),
  model: "moonshotai/kimi-k2.6",
  input: { topic: optional(TopicDto) },
})
export class MapAgent {}

@WorkflowFinish({
  name: "digest-workflow-finish",
  description: "The digest",
  output: WorkflowFinishTextDto,
})
export class DigestFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "digest-workflow",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(TickStart).toAgent(TickAgent).toFinish(DigestFinish),
    onStart(TextStart).toAgent(TextAgent).toFinish(DigestFinish),
    onStart(OptionalStart).toAgent(OptionalAgent).toFinish(DigestFinish),
    onStart(MapStart).toAgent(MapAgent).toFinish(DigestFinish),
  ],
})
export class DigestWorkflow {}
