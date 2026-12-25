/**
 * #1859 — a question to a person is a step like any other: a tree that rests or ends `AfterStep` lets its step in flight end and asks
 * nobody. Unpaused, it asks once.
 */
import { beforeEach, describe, expect } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { testWith } from "../../src/testing/index.js";
import { until } from "../helpers/until.js";
import { settle } from "./fixtures/fence-takeover.js";
import {
  AskingChildStart,
  AskingRootStart,
  QuestionAtRestApplication,
} from "./fixtures/question-at-rest.workflow.js";
import { queued, resetQueued } from "./fixtures/queued-child.workflow.js";
import {
  ask,
  bothReady,
  followed,
  gateOf,
  pass,
  passUntil,
  started,
  THREAD,
} from "./fixtures/queued-child.js";

beforeEach(resetQueued);

const test = testWith(QuestionAtRestApplication, { instances: 2 });
const WHERE = [
  { where: "the root", start: AskingRootStart },
  { where: "a child on another instance", start: AskingChildStart },
] as const;

describe("#1859: a question after the step in flight of a tree that starts no new step", () => {
  for (const { where, start } of WHERE)
    for (const kind of ["pause", "stop"] as const)
      test(`${where}, ${kind}: is not asked`, async ({ apps, clock }) => {
        const [first, second] = await bothReady(apps);
        const step = gateOf();
        queued.during.set("first", () => step.opened);
        const call = started(first, start);
        await until(() => queued.ran.includes("first"), "the step before the question");

        const answer = followed(ask(second, { kind, mode: InterruptMode.AfterStep }));
        await settle();
        // the holder's look, every 10 s, has found the request
        await pass(clock, 2);
        step.open();
        await pass(clock, 12);

        expect(answer.status()).not.toContain("threw");
        expect(queued.ran).toEqual(["first"]);
        expect(call.status()).toBe(kind === "pause" ? "paused" : "stopped");
        if (kind === "stop") return;

        const unpaused = followed(second.unpause(THREAD));
        await passUntil(clock, () => queued.ran.includes("asked"));
        await pass(clock, 3);
        expect(queued.ran).toEqual(["first", "asked"]);
        expect(unpaused.status()).toBe("paused");
      });
});
