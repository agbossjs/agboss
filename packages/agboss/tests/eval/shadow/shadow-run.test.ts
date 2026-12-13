/**
 * #1477 — the candidate's run of one kept execution, on an app that stands for it: the contexts it starts with, each
 * pause answered with its target's kept answer (a delegate's with who answered), the pause it rests at, a pause no
 * answer can reach, a failure kept as what it ended with; and the thread's earlier turns written only when there are some.
 */
import { describe, expect, it } from "vitest";
import { candidateRun, contextsOf } from "../../../src/eval/shadow/shadow-candidate-run.js";
import { writePastTurns } from "../../../src/eval/shadow/shadow-history.js";
import {
  ExecutionStatus,
  type AnyTenantApp,
  type ExecutionOutput,
} from "../../../src/app/types.js";
import type { AppDeps } from "../../../src/app/app-deps.js";
import { PauseResolution } from "../../../src/infrastructure/pause-record.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import type { PauseAnswerRecord } from "../../../src/flow/runtime/execution-record.js";
import { historyRecordOf } from "../fixtures/history-records.js";
import { asFixture } from "../../helpers/as-fixture.js";

/** A start, by its class: the app is handed it as is. */
const StartClass = asFixture<new () => unknown>(function start(): void {
  // never constructed
});

const paused = (pending: readonly { pauseId?: string; target: string }[]): ExecutionOutput =>
  asFixture<ExecutionOutput>({ status: ExecutionStatus.Paused, pending });
const finished = asFixture<ExecutionOutput>({ status: ExecutionStatus.Finished, pending: [] });

/** An app that answers `execute` and each `resume` in turn, and keeps what it was asked. */
function appOf(outputs: readonly (ExecutionOutput | Error)[]) {
  const calls: { kind: string; args: unknown[] }[] = [];
  let next = 0;
  const answer = (kind: string, args: unknown[]): Promise<ExecutionOutput> => {
    calls.push({ kind, args });
    const output = outputs[next++];
    return output instanceof Error || output === undefined
      ? Promise.reject(output ?? new Error("no output left"))
      : Promise.resolve(output);
  };
  const app = asFixture<AnyTenantApp>({
    execute: (...args: unknown[]) => answer("execute", args),
    resume: (...args: unknown[]) => answer("resume", args),
  });
  return { app, calls };
}

const pause = (target: string, extra: Partial<PauseAnswerRecord> = {}): PauseAnswerRecord =>
  asFixture<PauseAnswerRecord>({
    target,
    resolution: PauseResolution.Replied,
    decision: { approved: true },
    respondent: PauseRespondent.Owner,
    ...extra,
  });

const signal = new AbortController().signal;

describe("the candidate's run", () => {
  it("starts with the kept input on the kept thread, its tenant's values and its execution's", async () => {
    const { app, calls } = appOf([finished]);
    const record = historyRecordOf("e1");

    const ran = await candidateRun(app, StartClass, record, signal);

    expect(ran.output).toBe(finished);
    expect(calls).toEqual([
      {
        kind: "execute",
        args: [
          StartClass,
          record.input,
          {
            threadId: "thread-1",
            tenant: { tenantId: "acme", plan: "pro" },
            execution: { userId: "u-1" },
            signal,
          },
        ],
      },
    ]);
  });

  it("gives a tenant with no values its id, and no execution values when there were none", () => {
    expect(contextsOf(historyRecordOf("e1", { contexts: { tenant: {}, execution: {} } }))).toEqual({
      tenant: { tenantId: "acme" },
    });
  });

  it("answers each pause with its target's kept answer, a delegate's with who answered it", async () => {
    const { app, calls } = appOf([
      paused([{ pauseId: "p1", target: "approval" }]),
      paused([{ target: "channel-only" }, { pauseId: "p2", target: "task" }]),
      finished,
    ]);
    const record = historyRecordOf("e1", {
      pauses: [
        pause("approval", { decision: { approved: false } }),
        pause("task", { respondent: PauseRespondent.Delegate, actor: { id: "manager-1" } }),
      ],
    });

    const ran = await candidateRun(app, StartClass, record, signal);

    expect(ran.output).toBe(finished);
    expect(ran.restingAt).toBeUndefined();
    expect(calls.slice(1)).toStrictEqual([
      {
        kind: "resume",
        args: [
          { pauseId: "p1", decision: { approved: false } },
          { tenantId: "acme", signal },
        ],
      },
      {
        kind: "resume",
        args: [
          { pauseId: "p2", decision: { approved: true } },
          { tenantId: "acme", signal, actor: { id: "manager-1" } },
        ],
      },
    ]);
    expect(ran.kept.untaken()).toBeUndefined();
  });

  it("rests at a pause no kept answer is left for, and at one no answer can reach", async () => {
    const resting = paused([{ pauseId: "p1", target: "approval" }]);
    const unreachable = paused([{ target: "channel-only" }]);

    const atAnswerless = await candidateRun(
      appOf([resting]).app,
      StartClass,
      historyRecordOf("e1"),
      signal,
    );
    const atUnreachable = await candidateRun(
      appOf([unreachable]).app,
      StartClass,
      historyRecordOf("e1", { pauses: [pause("channel-only")] }),
      signal,
    );

    expect([atAnswerless.output, atAnswerless.restingAt]).toEqual([resting, "approval"]);
    expect([atUnreachable.output, atUnreachable.restingAt]).toEqual([unreachable, undefined]);
    expect(atUnreachable.kept.untaken()).toBe("channel-only");
  });

  it("keeps a failure as what the run ended with", async () => {
    const failure = new Error("boom");

    const ran = await candidateRun(appOf([failure]).app, StartClass, historyRecordOf("e1"), signal);

    expect([ran.output, ran.error]).toEqual([undefined, failure]);
  });
});

describe("the thread's earlier turns", () => {
  it("are written only when there are some", async () => {
    const created: unknown[] = [];
    const deps = asFixture<AppDeps>({
      turns: { createThread: (thread: unknown) => created.push(thread) },
    });

    await writePastTurns(deps, { tenantId: "acme", threadId: "t" }, []);

    expect(created).toEqual([]);
  });
});
