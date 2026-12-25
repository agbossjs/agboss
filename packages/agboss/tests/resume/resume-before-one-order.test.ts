import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionStatus } from "../../src/app/types.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { restingProblems, ResumeProblemCode } from "../../src/resume/resume-relation.js";
import { snapshotFromJson } from "../../src/resume/resume-read.js";
import type { ResumeSnapshot } from "../../src/resume/resume-snapshot.js";
import danishBefore from "../fixtures/locale-order/da.json" with { type: "json" };
import englishBefore from "../fixtures/locale-order/en.json" with { type: "json" };
import { deployed } from "../fixtures/locale-order/deploy.js";
import { recorded } from "../fixtures/locale-order/recorded.js";
import { answerOf, execute } from "../helpers/flow.js";
import { resetSharedDatabase } from "../helpers/shared-infrastructure.js";

/**
 * #1757: the releases before one order sorted names by the locale of the process. `en.json` and `da.json` are what the last
 * commit before it wrote for one frozen application under `C.UTF-8` and `da_DK.UTF-8`.
 *
 * An execution of such a release is made here by sorting as it did: every collator is Danish while it runs, and the
 * second test shows that this writes `da.json` exactly.
 */
const inDanish = new Intl.Collator("da").compare;

const APPROVED = { approved: true };
let database = new InMemoryDatabase();

/** Runs `work` as an earlier release under `da_DK.UTF-8` did. */
async function beforeInDanish<T>(work: () => Promise<T>): Promise<T> {
  const compare = vi.spyOn(Intl.Collator.prototype, "compare", "get").mockReturnValue(inDanish);
  try {
    return await work();
  } finally {
    compare.mockRestore();
  }
}

/** An execution left paused by an instance that is gone. */
async function pausedOf(start: "NotesStart" | "PickStart") {
  const pod = await deployed(database, "before");
  const paused = await execute(pod.app, pod[start], { topic: "t" });
  await pod.app.close();
  expect(paused.status).toBe(ExecutionStatus.Paused);
  return paused;
}

/** Waits for the background looks of a just-started instance: store calls only, no timer. */
async function looked(): Promise<void> {
  for (let turn = 0; turn < 200; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  database = new InMemoryDatabase();
  resetSharedDatabase();
});

describe("what the release before wrote", () => {
  it("AC2, AC3: under an English-like locale the hashes, the snapshot and the checkpoints are the same, byte for byte", async () => {
    expect(JSON.stringify(await recorded())).toBe(JSON.stringify(englishBefore));
  });

  it("under da_DK it was the Danish order, which moved the hashes and the names of slots", async () => {
    expect(JSON.stringify(await beforeInDanish(recorded))).toBe(JSON.stringify(danishBefore));
    expect(danishBefore.snapshotHash).not.toBe(englishBefore.snapshotHash);
    expect(danishBefore.configHashes["notes-workflow"]).not.toBe(
      englishBefore.configHashes["notes-workflow"],
    );
  });
});

describe("an execution paused before one order, under an English-like locale", () => {
  it("AC2: is answered and finishes with the lists of several classes it held", async () => {
    const paused = await pausedOf("NotesStart");
    const { app } = await deployed(database, "after");

    const done = await app.resume(answerOf(paused, APPROVED));
    await app.close();

    expect(done).toMatchObject({
      status: ExecutionStatus.Finished,
      output: {
        report: '[[{"first":"one"},{"last":"two"}],[{"api":"three"},{"address":"four"}]]',
      },
    });
  });

  it("is cancelled, and the undo is given the list its action made", async () => {
    const paused = await pausedOf("NotesStart");
    const { app, seen } = await deployed(database, "after");

    await app.cancel(paused.threadId);
    await looked();
    await app.close();

    expect(seen).toEqual(['undo [{"first":"one"},{"last":"two"}]']);
  });

  it("finishes inside a child with two finishes", async () => {
    const paused = await pausedOf("PickStart");
    const { app } = await deployed(database, "after");

    const done = await app.resume(answerOf(paused, APPROVED));
    await app.close();

    expect(done).toMatchObject({ status: ExecutionStatus.Finished, output: { first: "one" } });
  });
});

describe("an execution paused before one order, under da_DK", () => {
  it("is refused with [resume.missing-value] while it holds a list whose name was sorted otherwise, then held: never read wrongly", async () => {
    const before = await beforeInDanish(() => deployed(database, "before"));
    const paused = await beforeInDanish(() =>
      execute(before.app, before.NotesStart, { topic: "t" }),
    );
    const after = await deployed(database, "after");

    await expect(after.app.resume(answerOf(paused, APPROVED))).rejects.toThrow(
      /\[resume\.missing-value\].*list:oneOf\(AaNoteDto,ZNoteDto\)/,
    );
    await before.app.close();
    await after.app.close();
    const last = await deployed(database, "last");
    await looked();
    const held = (await last.app.listHeld()).items.map((one) => one.reason);
    await expect(last.app.resume(answerOf(paused, APPROVED))).rejects.toBeInstanceOf(
      ExecutionError.Held,
    );
    await last.app.close();

    expect(held).toEqual([HoldReason.NoCompatibleBuild]);
    expect([...after.seen, ...last.seen]).toEqual([]);
  });

  it("is held by a cancel, its undo not run without the list; the release before lifts it, cancels it and undoes it", async () => {
    const paused = await beforeInDanish(() => pausedOf("NotesStart"));
    const after = await deployed(database, "after");
    await looked();

    const cancelled = after.app.cancel(paused.threadId);
    await expect(cancelled).rejects.toBeInstanceOf(ExecutionError.HoldUndoBlocked);
    await expect(cancelled).rejects.toThrow(/release that started it, under the same locale/);
    const held = (await after.app.listHeld()).items.map((one) => one.reason);
    await after.app.close();
    const undone = await beforeInDanish(async () => {
      const before = await deployed(database, "before again");
      await before.app.liftHold({ executionId: paused.executionId });
      await before.app.cancel(paused.threadId);
      await looked();
      await before.app.close();
      return before.seen;
    });

    // the look at the builds held the tree before the cancel did: the first reason stays
    expect(held).toEqual([HoldReason.NoCompatibleBuild]);
    expect(after.seen).toEqual([]);
    expect(undone).toEqual(['undo [{"first":"one"},{"last":"two"}]']);
  });

  it("is incompatible with [resume.missing-value] also where the list is optional, for the value is there under another name", () => {
    const optionalOf = ({ snapshot }: { readonly snapshot: unknown }): ResumeSnapshot => {
      const json = JSON.stringify(snapshot).replaceAll('"isRequired":true', '"isRequired":false');
      return snapshotFromJson(JSON.parse(json) as unknown) as ResumeSnapshot;
    };
    const danishOld = optionalOf(danishBefore);
    const english = optionalOf(englishBefore);
    const at = { workflow: "notes-workflow", node: "approve-notes-external-task" };
    const messages = restingProblems(danishOld, english, at)
      .filter((one) => one.code === ResumeProblemCode.MissingValue)
      .map((one) => one.message);

    expect(messages).toEqual([
      expect.stringContaining("z-report-action reads list:oneOf(AaNoteDto,ZNoteDto)"),
    ]);
    expect(restingProblems(english, english, at)).toEqual([]);
  });

  it("finishes with its own value when it rests inside a child whose two finishes were sorted otherwise", async () => {
    const paused = await beforeInDanish(() => pausedOf("PickStart"));
    const { app } = await deployed(database, "after");

    const done = await app.resume(answerOf(paused, APPROVED));
    await app.close();

    expect(done).toMatchObject({ status: ExecutionStatus.Finished, output: { first: "one" } });
  });

  it("is incompatible with [resume.incompatible-routing] when it rests at the launch of such a child", () => {
    const [danishOld, english] = [danishBefore, englishBefore].map(({ snapshot }) =>
      snapshotFromJson(snapshot),
    );
    const at = { workflow: "pick-workflow", node: "choose-workflow" };
    const problems = restingProblems(danishOld as ResumeSnapshot, english as ResumeSnapshot, at);

    expect(problems.map((one) => one.code)).toEqual([ResumeProblemCode.IncompatibleRouting]);
  });

  it("a child it queued is taken by an instance of the release after, for nothing it holds has another name", async () => {
    const before = await beforeInDanish(() => deployed(database, "before"));
    const after = await deployed(database, "after");

    const done = await execute(before.app, before.QueueStart, { topic: "queued" });
    await before.app.close();
    await after.app.close();

    expect(done).toMatchObject({ status: ExecutionStatus.Finished, output: { report: "queued" } });
  });
});
