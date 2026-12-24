/**
 * #1685 AC1, AC2 on a running application: a project detector that never answers cannot hang `execute()` while it
 * holds the tree's lease — the observer still gets typed events (their strings `MASK_FAILED`), and a model call
 * through it is refused with a PII error, no prompt carrying the placeholder.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { HeldLease } from "../../src/app/held-lease.js";
import { MASK_FAILED } from "../../src/pii/detector-timeout.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { logged, resetLogged } from "../helpers/log.js";
import {
  ExcludingAgent,
  ExcludingStart,
  observed,
  ReadingAgent,
  ReadingStart,
  StuckDetectorApplication,
  stuckDetector,
} from "./detector-bounds-1685.fixture.js";

const test = testWith(StuckDetectorApplication);
const SECRET = "alice@example.com";

beforeEach(() => {
  stuckDetector.reset();
  observed.reset();
  resetLogged();
});

describe("#1685 AC1: a stuck detector cannot hang the step that holds the lease", () => {
  test("AC1: the observer's events arrive typed with MASK_FAILED leaves, the step ends and the lease is released", async ({
    app,
    clock,
    mockModel,
  }) => {
    mockModel(ExcludingAgent).thenReturn(replyWith(`seen ${SECRET}`));
    const releases = vi.spyOn(HeldLease.prototype, "release");

    const run = execute(app, ExcludingStart, { text: `mail ${SECRET}` });
    // each observer event is masked under its own one deadline: a few of them in a row
    for (let turn = 0; turn < 12; turn += 1) await clock.advance(seconds(5));
    const result = await run;

    expect(result.status).toBe("finished");
    expect(observed.starts.length).toBeGreaterThan(0);
    expect(observed.ends.length).toBeGreaterThan(0);
    const events = JSON.stringify([observed.starts, observed.ends]);
    expect(events).not.toContain(SECRET);
    expect(events).toContain(MASK_FAILED);
    expect(typeof observed.starts[0]?.input).toBe("string");
    expect(releases).toHaveBeenCalled();
    releases.mockRestore();
    // review 0.1.4 I-4: the placeholders are told on the log, never a silent loss
    expect(logged.filter((entry) => entry.code === "pii.mask-failed").length).toBeGreaterThan(0);
  });

  test("AC1: no N x 5 s — a run of many events and records costs a few deadlines, not one per string", async ({
    app,
    clock,
    mockModel,
  }) => {
    mockModel(ExcludingAgent).thenReturn(replyWith("ok"));

    const run = execute(app, ExcludingStart, { text: "hello" }, { includeRecord: true });
    let turns = 0;
    const done = run.then((result) => result);
    let finished = false as boolean;
    void done.then(() => {
      finished = true;
    });
    while (!finished && turns < 40) {
      await clock.advance(seconds(5));
      turns += 1;
    }

    expect(finished).toBe(true);
    // a deadline is per walk; the record and every event are a few walks, never one per string of the tree
    expect(turns).toBeLessThan(20);
    expect(JSON.stringify((await done).record)).not.toContain("hello");
  });
});

describe("#1685 AC2: a model call under a stuck detector is refused", () => {
  test("AC2: the call is refused with the PII error, the model gets no prompt and the lease is released", async ({
    app,
    clock,
    mockModel,
  }) => {
    const script = mockModel(ReadingAgent);
    // a scripted answer waits for a call; none must come
    script.respondWith(() => replyWith("never"));
    const releases = vi.spyOn(HeldLease.prototype, "release");

    const run = execute(app, ReadingStart, { text: `mail ${SECRET}` }).then(
      (output) => ({ output }),
      (error: unknown) => ({ error }),
    );
    for (let turn = 0; turn < 12; turn += 1) await clock.advance(seconds(5));
    const outcome = await run;

    const failure =
      "error" in outcome
        ? outcome.error
        : (outcome.output as { error?: unknown; status: string }).error;
    expect(JSON.stringify(failure)).toContain("pii");
    expect(script.requests).toHaveLength(0);
    expect(JSON.stringify(script.requests)).not.toContain(MASK_FAILED);
    expect(releases).toHaveBeenCalled();
    releases.mockRestore();
  });
});
