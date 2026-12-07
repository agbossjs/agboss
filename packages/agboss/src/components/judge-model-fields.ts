import type { Class } from "./injection.js";

/** What a code judge that injects a judge model records of it (`@Judge({ model, modelProvider, maxModelCalls })`, #1462). */
export interface JudgeOwnModelFields {
  readonly model?: string;
  readonly modelProvider?: Class;
  readonly maxModelCalls?: number;
}
