import type { Class } from "../components/injection.js";
import { Idempotency } from "../app/idempotency.js";
import { Files } from "../a2a/files/files.service.js";
import { StepLogger } from "../logging/step-logger.js";
import { LogPipeline } from "../logging/log-pipeline.js";
import { ReflectionScoring } from "../reflection/scoring.js";
import { ReflectionService } from "../reflection/service.js";

/**
 * The framework's services a component injects without listing them (#505, #890, #1317: `Idempotency`), created by the application's container over its infrastructure — never
 * infrastructure itself.
 */
export const CORE_SERVICES: readonly (readonly [Class, Class])[] = [
  [Idempotency, Idempotency],
  // #859: what a step reads and keeps its A2A task's files with
  [Files, Files],
  // #1610: what a component logs with — stamped with its step, masked, in the order of the calls
  [StepLogger, StepLogger],
  [LogPipeline, LogPipeline],
  // #1664: the reads of the reflection rollups, for a project's own reflection workflow
  [ReflectionService, ReflectionService],
  [ReflectionScoring, ReflectionScoring],
];
