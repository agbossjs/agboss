import { ExecutionStatus, type AnyTenantApp, type ExecutionOutput } from "@agboss/core";
import { memoryLine, outputText, summaryLine, threadLine, unstreamedAnswer } from "./approve.js";
import type { CommandContext } from "./context.js";
import { costSummary, costTotal, costTrace } from "./finops.js";
import type { KeptText } from "./kept-text.js";
import type { CliPausedItem } from "./run-pause.js";

/** A run that rests at a pause. */
export type PausedOutput = Extract<ExecutionOutput, { readonly status: ExecutionStatus.Paused }>;

export function reportFinished(
  context: CommandContext,
  app: AnyTenantApp,
  result: ExecutionOutput,
  kept: KeptText,
): void {
  const reply = context.json ? context.io.stderr : context.io.stdout;
  const answer = context.json ? undefined : unstreamedAnswer(result, kept.text());
  if (answer !== undefined) reply.write(answer);
  reply.write("\n");
  context.warn(`${threadLine(result)}  (continue with --thread ${result.threadId})`);
  context.warn(`config: ${app.name} | ${summaryLine(result)}`);
  const memory = memoryLine(result);
  if (memory !== undefined) context.warn(memory);
  context.warn(`cost: ${costSummary(result.spend)}`);
  costTrace(result.spend).forEach((line) => {
    context.warn(`  ${line}`);
  });
  context.warn(costTotal(result.spend));
}

export function reportPaused(
  context: CommandContext,
  app: AnyTenantApp,
  result: ExecutionOutput,
  pending: readonly CliPausedItem[],
): void {
  context.say(
    `paused: ${String(pending.length)} pending pause(s) on ${threadLine(result)} (execution ${result.executionId})`,
  );
  for (const item of pending) {
    context.say(`  ${item.pauseId}  ${item.kind}  ${item.target} (${item.respondent})`);
    context.say(`    resume: ${item.resumeCommand}`);
  }
  context.warn(`config: ${app.name} | ${summaryLine(result)}`);
  context.warn(`cost: ${costSummary(result.spend)}`);
  costTrace(result.spend).forEach((line) => {
    context.warn(`  ${line}`);
  });
  context.warn(costTotal(result.spend));
}

/** The `--json` result of a run that finished (or ended), carrying the reply text. */
export function finishedOutputOf(
  startName: { readonly start?: string },
  result: ExecutionOutput,
): Record<string, unknown> {
  const { threadId: thread, status, finish, output: answer } = result;
  return {
    ...startName,
    thread,
    executionId: result.executionId,
    tenantId: result.tenantId,
    status,
    text: outputText(result),
    ...(finish === undefined ? {} : { finish: finish.name, output: answer }),
    cost: costTotal(result.spend),
  };
}

/** The `--json` result of a run that paused: every pending pause with its resume command. */
export function pausedOutputOf(
  startName: { readonly start?: string },
  result: PausedOutput,
  pending: readonly CliPausedItem[],
): Record<string, unknown> {
  return {
    ...startName,
    thread: result.threadId,
    executionId: result.executionId,
    tenantId: result.tenantId,
    status: result.status,
    isExternallyPaused: result.isExternallyPaused,
    ...(result.isHeld === true ? { isHeld: true, holdReason: result.holdReason } : {}),
    pending,
    cost: costTotal(result.spend),
  };
}
