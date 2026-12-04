import { describe, expect, it } from "vitest";
import {
  ResumeProblemCode,
  restingProblems,
  restingVerdicts,
  type RestingPoint,
} from "../../src/resume/resume-relation.js";
import { dtosOfSlot } from "../../src/resume/resume-relation.js";
import { SNAPSHOT_FORMAT_VERSION, snapshotHashOf } from "../../src/resume/resume-snapshot.js";
import { snapshotOf, type OfferOptions } from "./offer-builds.js";

const WORKFLOW = "offer-workflow";
const DRAFTING: RestingPoint = { workflow: WORKFLOW, node: "drafter-agent" };
const APPROVAL: RestingPoint = { workflow: WORKFLOW, node: "approve-offer-external-task" };

/** The problems of an execution resting at `point` of the first build, under a build that changed `change`. */
async function problemsOf(
  change: OfferOptions,
  point: RestingPoint = APPROVAL,
  before: OfferOptions = {},
) {
  const [old, next] = await Promise.all([snapshotOf(before), snapshotOf(change)]);
  return restingProblems(old.snapshot, next.snapshot, point);
}

const codes = (problems: readonly { readonly code: ResumeProblemCode }[]): ResumeProblemCode[] =>
  problems.map((one) => one.code);

describe("#1465 the resume relation: what a deployment may change", () => {
  it("AC1: a prompt edit keeps the snapshot and strands nobody, at any resting point", async () => {
    const old = await snapshotOf();
    const edited = await snapshotOf({ prompt: "Draft the offer, politely." });

    expect(edited.snapshotHash).toBe(old.snapshotHash);
    expect(restingVerdicts(old.snapshot, edited.snapshot).flatMap((one) => one.problems)).toEqual(
      [],
    );
  });

  it("the snapshot is the same build twice, and says its format", async () => {
    const first = await snapshotOf();
    const second = await snapshotOf();

    expect(snapshotHashOf(first.snapshot)).toBe(snapshotHashOf(second.snapshot));
    expect(first.snapshot.snapshotFormatVersion).toBe(SNAPSHOT_FORMAT_VERSION);
    expect(SNAPSHOT_FORMAT_VERSION).toBe(2);
  });

  it("AC3: an agent added on another route of the same workflow breaks no pause elsewhere", async () => {
    const problems = await problemsOf({ extraRoute: true });

    expect(problems).toEqual([]);
    const old = await snapshotOf();
    const added = await snapshotOf({ extraRoute: true });
    expect(added.snapshotHash).not.toBe(old.snapshotHash);
  });

  it("AC2: a new required field of the answer is named with its target", async () => {
    const problems = await problemsOf({ reasonRequired: true });

    expect(codes(problems)).toContain(ResumeProblemCode.IncompatibleAnswer);
    const [first] = problems;
    expect(first?.node).toBe(APPROVAL.node);
    expect(first?.message).toContain("reason");
  });

  it("AC2: a removed required field of the answer is named with its target", async () => {
    const problems = await problemsOf({ note: "gone" });

    expect(codes(problems)).toContain(ResumeProblemCode.IncompatibleAnswer);
    expect(problems.map((one) => one.message).join("\n")).toContain("note");
  });

  it("an answer field that became optional is compatible", async () => {
    expect(await problemsOf({ note: "optional" })).toEqual([]);
  });

  it("AC4: an undo that reads another DTO than the open entries hold is an incompatible compensation", async () => {
    const problems = await problemsOf({ undoReads: "draft" });

    expect(codes(problems)).toEqual([ResumeProblemCode.IncompatibleCompensation]);
    expect(problems[0]?.message).toContain("book-offer-action");
    expect(problems[0]?.message).toContain("DraftDto");
  });

  it("AC11: a renamed node is a removed one, named with the node", async () => {
    const problems = await problemsOf({ taskName: "sign-off-offer-external-task" });

    expect(problems).toEqual([
      expect.objectContaining({
        code: ResumeProblemCode.NodeRemoved,
        node: APPROVAL.node,
        workflow: WORKFLOW,
      }),
    ]);
  });

  it("a value the checkpoint holds that the new DTO no longer accepts is an incompatible scope", async () => {
    const problems = await problemsOf({ draftMaxLength: 50 });

    expect(codes(problems)).toContain(ResumeProblemCode.IncompatibleScope);
    expect(problems.map((one) => one.message).join("\n")).toContain("DraftDto");
  });

  it("a ceiling lower than one the execution may be past is a tightened limit", async () => {
    const problems = await problemsOf({ maxVisits: 2 }, DRAFTING);

    expect(codes(problems)).toEqual([ResumeProblemCode.TightenedLimit]);
    expect(problems[0]?.message).toContain("maxVisits");
  });

  it("a ceiling that was loosened is compatible", async () => {
    expect(await problemsOf({}, DRAFTING, { maxVisits: 2 })).toEqual([]);
  });

  it("a workflow the new build no longer has strands its resting points", async () => {
    const old = await snapshotOf();
    const without = { ...old.snapshot, workflows: {} };

    const problems = restingProblems(old.snapshot, without, APPROVAL);

    expect(codes(problems)).toEqual([ResumeProblemCode.WorkflowRemoved]);
  });

  it("a resting point the old build does not have is none to check", async () => {
    const old = await snapshotOf();

    expect(
      restingProblems(old.snapshot, old.snapshot, { workflow: WORKFLOW, node: "nowhere" }),
    ).toEqual([]);
  });
});

describe("#1465 the slots of a path scope name their DTOs", () => {
  it("a DTO, a list of one and a list of several", () => {
    expect(dtosOfSlot("OfferDto")).toEqual(["OfferDto"]);
    expect(dtosOfSlot("list:OfferDto")).toEqual(["OfferDto"]);
    expect(dtosOfSlot("list:oneOf(ADto,BDto)")).toEqual(["ADto", "BDto"]);
  });
});
