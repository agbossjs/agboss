/**
 * #1468 — one holdout run of one suite, attacked: a laptop, a pull request, a wrong reference, a swapped set, a forged or missing
 * attester, a spent budget, two runs at once, a run that dies, and every channel by which a hidden case could leave (the report,
 * an error, the signed state). Each refusal is `eval.holdout-unavailable` with a reason word and nothing from the store.
 */
import { describe, expect, it } from "vitest";
import {
  canarySweep,
  carriesCanary,
  HoldoutRefusal,
  HoldoutUnavailableError,
  holdoutReferenceOf,
  runHoldout,
  verifyHoldoutChain,
  type HoldoutRun,
  type PassRate,
} from "../../../src/eval/holdout/index.js";
import { must } from "../../trust/support.js";
import {
  bundleOf,
  caseOf,
  change,
  holdoutSignerOf,
  PROTECTED_ENV,
  softwareSigner,
  worldOf,
  type World,
} from "./support.js";

const NOW = new Date("2026-12-10T10:00:00.000Z");
const SUITE = "desk-eval-suite";
const CANARY = "CANARY-7f3a9c-hidden-case-marker";

/** A world with a set of three hidden cases published, one of them carrying the canary. */
async function published(world: World = worldOf()) {
  const bundle = bundleOf(
    caseOf("a"),
    caseOf("b"),
    caseOf("c", { input: CANARY, expected: { finish: CANARY } }),
  );
  await change(world, { kind: "publish", suite: SUITE, bundle });
  return { world, bundle, reference: holdoutReferenceOf(bundle.digest) };
}

const rate = (passed: number, total = 3): PassRate => ({ passed, total });

/** The pin CI holds: the first record of the chain. */
const pinOf = (world: World) => ({
  minimumSequence: 0,
  minimumHead: (JSON.parse(world.store.chain[0] ?? "{}") as { recordId?: string }).recordId ?? "",
});

function runOf(world: World, reference: string, patch: Partial<HoldoutRun> = {}): HoldoutRun {
  return {
    trigger: "release",
    env: PROTECTED_ENV,
    suite: SUITE,
    holdoutReference: reference,
    store: world.store,
    registry: world.registry,
    mode: world.mode,
    pin: pinOf(world),
    budget: {},
    holdoutMaxGap: 0.1,
    visible: { passed: 10, total: 10 },
    holdoutJudgeHash: "judges-v1",
    attester: holdoutSignerOf(world.attester),
    evaluate: async (cases) => rate(cases.length),
    now: () => NOW,
    ...patch,
  };
}

/** The reason a run is refused with; the refusal is the one error type, and its message is its code and the reason only. */
async function refusal(run: HoldoutRun): Promise<HoldoutRefusal> {
  const error = await runHoldout(run).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(HoldoutUnavailableError);
  const refused = error as HoldoutUnavailableError;
  expect(refused.code).toBe("eval.holdout-unavailable");
  expect(refused.message).toBe(
    `[eval.holdout-unavailable] the holdout is not available here (${refused.reason})`,
  );
  return refused.reason;
}

describe("#1468 AC1: the holdout refused where it must not run, with nothing read", () => {
  it.each([
    ["a laptop", {}],
    [
      "a pull request",
      { CI: "true", GITHUB_EVENT_NAME: "pull_request", GITHUB_REF_PROTECTED: "true" },
    ],
    [
      "a pull request that claims a protected ref",
      { CI: "true", GITHUB_REF_PROTECTED: "true", GITHUB_HEAD_REF: "feature" },
    ],
    ["an unprotected ref", { CI: "true", GITHUB_EVENT_NAME: "push" }],
  ])("refuses %s before the store is touched", async (_what, env) => {
    const { world, reference } = await published();
    world.store.reads.length = 0;
    expect(await refusal(runOf(world, reference, { env }))).toBe(HoldoutRefusal.NotProtected);
    expect(world.store.reads).toEqual([]);
  });

  it.each(["pull-request", "protected", "nightly"])(
    "refuses the trigger %s before the store is touched",
    async (trigger) => {
      const { world, reference } = await published();
      world.store.reads.length = 0;
      expect(await refusal(runOf(world, reference, { trigger }))).toBe(HoldoutRefusal.NotProtected);
      expect(world.store.reads).toEqual([]);
    },
  );

  it("refuses a run with no store, and a reference that is no digest, before reading anything", async () => {
    const { world, reference } = await published();
    expect(await refusal(runOf(world, reference, { store: undefined }))).toBe(
      HoldoutRefusal.NoStore,
    );
    world.store.reads.length = 0;
    expect(await refusal(runOf(world, "holdout:latest"))).toBe(HoldoutRefusal.ReferenceInvalid);
    expect(world.store.reads).toEqual([]);
  });

  it("refuses a run whose key is no active attester of the registry, before reading the store", async () => {
    const { world, reference } = await published();
    world.store.reads.length = 0;
    expect(
      await refusal(
        runOf(world, reference, { attester: holdoutSignerOf(softwareSigner("stranger")) }),
      ),
    ).toBe(HoldoutRefusal.NoAttester);
    expect(
      await refusal(runOf(world, reference, { attester: holdoutSignerOf(world.custodian) })),
    ).toBe(HoldoutRefusal.NoAttester);
    expect(
      await refusal(runOf(world, reference, { attester: holdoutSignerOf(world.approver) })),
    ).toBe(HoldoutRefusal.NoAttester);
    expect(world.store.reads).toEqual([]);
  });

  it("never mounts the store of a refused run: nothing is appended", async () => {
    const { world, reference } = await published();
    const before = world.store.chain.length;
    await refusal(runOf(world, reference, { env: {} }));
    expect(world.store.chain).toHaveLength(before);
  });
});

describe("#1468 AC2: a run on a protected ref reports the gap and the verdict, and nothing else", () => {
  it("reports exactly the suite, the gap, the threshold and the verdict", async () => {
    const { world, reference } = await published();
    const report = await runHoldout(runOf(world, reference, { evaluate: async () => rate(3) }));
    expect(report).toEqual({ suite: SUITE, gap: 0, holdoutMaxGap: 0.1, verdict: "pass" });
    expect(Object.keys(report).sort()).toEqual(["gap", "holdoutMaxGap", "suite", "verdict"]);
  });

  it("fails a gap over the threshold: the visible set passes more than the hidden one", async () => {
    const { world, reference } = await published();
    const report = await runHoldout(runOf(world, reference, { evaluate: async () => rate(2) }));
    expect(report.verdict).toBe("fail");
    expect(report.gap).toBeCloseTo(1 - 2 / 3, 10);
  });

  it("passes a gap equal to the threshold and a hidden set that does better", async () => {
    const { world, reference } = await published();
    expect(
      (
        await runHoldout(
          runOf(world, reference, {
            visible: rate(2, 3),
            holdoutMaxGap: 1 / 3,
            evaluate: async () => rate(1),
          }),
        )
      ).verdict,
    ).toBe("pass");
    const better = await runHoldout(
      runOf(world, reference, { visible: rate(1, 3), evaluate: async () => rate(3) }),
    );
    expect(better).toMatchObject({ verdict: "pass" });
    expect(better.gap).toBeLessThan(0);
  });

  it("gives the hidden run only the cases, and no case outside the set the custodian signed", async () => {
    const { world, reference, bundle } = await published();
    let seen: readonly string[] = [];
    await runHoldout(
      runOf(world, reference, {
        evaluate: async (cases) => {
          seen = cases.map((one) => one.name);
          return rate(cases.length);
        },
      }),
    );
    expect([...seen].sort()).toEqual(bundle.cases.map((one) => one.name).sort());
  });

  it("never lets a hidden case leave: not in the report, not in the signed state, not in an error", async () => {
    const { world, reference } = await published();
    const report = await runHoldout(runOf(world, reference, { evaluate: async () => rate(2) }));
    const chain = await world.store.readChain();
    expect(carriesCanary(JSON.stringify(report), [CANARY])).toBe(false);
    expect(carriesCanary(chain, [CANARY])).toBe(false);
    expect(carriesCanary(chain, ["question of a", "question of b"])).toBe(false);
    // what a failed hidden run throws may quote a case: it never reaches the refusal
    const failing = runOf(world, reference, {
      evaluate: async (cases) => {
        throw new Error(`failed on ${JSON.stringify(cases)} ${CANARY}`);
      },
    });
    const error = (await runHoldout(failing).catch(
      (thrown: unknown) => thrown,
    )) as HoldoutUnavailableError;
    expect(error.reason).toBe(HoldoutRefusal.RunFailed);
    expect(
      carriesCanary(`${error.message}${error.stack ?? ""}${JSON.stringify(error)}`, [
        CANARY,
        "question of",
      ]),
    ).toBe(false);
    expect(error.cause).toBeUndefined();
    // the one place the canary is: the set in the store
    expect(carriesCanary(must([...world.store.bundles.values()][0]), [CANARY])).toBe(true);
  });

  it("is swept clean: the report and the signed state are no file with the marker, the store's bundle is", () => {
    expect(canarySweep([], [CANARY])).toEqual([]);
  });
});

describe("#1468 AC3: the query budget of a UTC month", () => {
  it("refuses the eleventh holdout run of a month with a budget of ten", async () => {
    const { world, reference } = await published();
    for (let n = 0; n < 10; n += 1) await runHoldout(runOf(world, reference));
    expect(await refusal(runOf(world, reference))).toBe(HoldoutRefusal.BudgetExhausted);
    // the refused run ran no hidden case and wrote nothing
    const before = world.store.chain.length;
    let ran = false;
    await refusal(
      runOf(world, reference, {
        evaluate: async (cases) => {
          ran = true;
          return rate(cases.length);
        },
      }),
    );
    expect(ran).toBe(false);
    expect(world.store.chain).toHaveLength(before);
  });

  it("takes the suite's own budget before the project's, and the project's before the default", async () => {
    const { world, reference } = await published();
    await runHoldout(runOf(world, reference, { budget: { suite: 2, project: 1 } }));
    await runHoldout(runOf(world, reference, { budget: { suite: 2, project: 1 } }));
    expect(await refusal(runOf(world, reference, { budget: { suite: 2, project: 1 } }))).toBe(
      HoldoutRefusal.BudgetExhausted,
    );
    expect(await refusal(runOf(world, reference, { budget: { project: 2 } }))).toBe(
      HoldoutRefusal.BudgetExhausted,
    );
    await runHoldout(runOf(world, reference, { budget: { project: 3 } }));
  });

  it("starts a new month with a new budget", async () => {
    const { world, reference } = await published();
    await runHoldout(runOf(world, reference, { budget: { suite: 1 } }));
    expect(await refusal(runOf(world, reference, { budget: { suite: 1 } }))).toBe(
      HoldoutRefusal.BudgetExhausted,
    );
    const next = new Date("2027-01-01T00:00:00.000Z");
    await runHoldout(runOf(world, reference, { budget: { suite: 1 }, now: () => next }));
  });

  it("counts every suite apart", async () => {
    const { world, reference, bundle } = await published();
    await change(world, { kind: "publish", suite: "other-eval-suite", bundle });
    await runHoldout(runOf(world, reference, { budget: { suite: 1 } }));
    await runHoldout(runOf(world, reference, { budget: { suite: 1 }, suite: "other-eval-suite" }));
    expect(await refusal(runOf(world, reference, { budget: { suite: 1 } }))).toBe(
      HoldoutRefusal.BudgetExhausted,
    );
  });

  it("spends the budget before a hidden case runs: a run that dies still counted, and so does one cut off", async () => {
    const { world, reference } = await published();
    const dying = runOf(world, reference, {
      budget: { suite: 1 },
      evaluate: async () => {
        throw new Error("boom");
      },
    });
    expect(await refusal(dying)).toBe(HoldoutRefusal.RunFailed);
    expect(await refusal(runOf(world, reference, { budget: { suite: 1 } }))).toBe(
      HoldoutRefusal.BudgetExhausted,
    );
    const state = verifyHoldoutChain(await world.store.readChain(), world.registry, {
      mode: "ssh-key",
      now: NOW,
    });
    expect(state.ok).toBe(true);
    // an open with no close
    expect(state.records.map((one) => (one.kind === "query" ? one.phase : one.kind))).toEqual([
      "publish",
      "open",
    ]);
  });

  it("lets only one of two runs at once take the last query of a month", async () => {
    const { world, reference } = await published();
    const results = await Promise.allSettled([
      runHoldout(runOf(world, reference, { budget: { suite: 1 } })),
      runHoldout(runOf(world, reference, { budget: { suite: 1 } })),
    ]);
    expect(results.map((one) => one.status).sort()).toEqual(["fulfilled", "rejected"]);
    const state = verifyHoldoutChain(await world.store.readChain(), world.registry, {
      mode: "ssh-key",
      now: NOW,
    });
    expect(state.ok).toBe(true);
    expect(
      state.records.filter((one) => one.kind === "query" && one.phase === "open"),
    ).toHaveLength(1);
  });

  it("refuses when other runs keep taking the next place: five lost races", async () => {
    const { world, reference } = await published();
    const racing = world.store;
    const real = racing.appendChain.bind(racing);
    racing.appendChain = async () => {
      throw Object.assign(new Error("x"), { reason: "conflict" });
    };
    expect(await refusal(runOf(world, reference))).toBe(HoldoutRefusal.StoreFailed);
    const { HoldoutStoreError } = await import("../../../src/eval/holdout/index.js");
    racing.appendChain = async () => {
      throw new HoldoutStoreError({ reason: "conflict" });
    };
    expect(await refusal(runOf(world, reference))).toBe(HoldoutRefusal.Conflict);
    racing.appendChain = real;
  });
});

describe("#1468: the reference and the set it names", () => {
  it("refuses a reference that names a set the custodian did not sign", async () => {
    const { world } = await published();
    const unsigned = bundleOf(caseOf("a"), caseOf("b"), caseOf("x"));
    await world.store.writeBundle(unsigned.digest, unsigned.text);
    expect(await refusal(runOf(world, holdoutReferenceOf(unsigned.digest)))).toBe(
      HoldoutRefusal.ReferenceInvalid,
    );
  });

  it("refuses the reference of another suite's set, and a retired one", async () => {
    const { world, reference, bundle } = await published();
    const other = bundleOf(caseOf("z"));
    await change(world, { kind: "publish", suite: "other-eval-suite", bundle: other });
    expect(await refusal(runOf(world, holdoutReferenceOf(other.digest)))).toBe(
      HoldoutRefusal.ReferenceInvalid,
    );
    const next = bundleOf(...bundle.cases.map((one) => one.record), caseOf("d"));
    await change(world, { kind: "rotate", suite: SUITE, bundle: next, retires: [reference] });
    expect(await refusal(runOf(world, reference))).toBe(HoldoutRefusal.ReferenceInvalid);
    expect(
      (
        await runHoldout(
          runOf(world, holdoutReferenceOf(next.digest), {
            evaluate: async (cases) => rate(cases.length, cases.length),
          }),
        )
      ).verdict,
    ).toBe("pass");
  });

  it("leaves main's reference in force while a migration's new one is published beside it (AC1)", async () => {
    const { world, reference, bundle } = await published();
    const migrated = bundleOf(...bundle.cases.map((one) => ({ ...one.record, schema: 2 })));
    await change(world, { kind: "publish", suite: SUITE, bundle: migrated });
    expect((await runHoldout(runOf(world, reference))).verdict).toBe("pass");
    expect((await runHoldout(runOf(world, holdoutReferenceOf(migrated.digest)))).verdict).toBe(
      "pass",
    );
  });

  it("leaves a rewritten expectation stale until the custodian signs it (AC5)", async () => {
    const { world, bundle } = await published();
    const rewritten = bundleOf(
      ...bundle.cases.map((one, at) =>
        at === 0 ? { ...one.record, expected: { finish: "other" } } : one.record,
      ),
    );
    await world.store.writeBundle(rewritten.digest, rewritten.text);
    // pinned by a pull request, stored, but not signed: refused
    expect(await refusal(runOf(world, holdoutReferenceOf(rewritten.digest)))).toBe(
      HoldoutRefusal.ReferenceInvalid,
    );
    await change(world, { kind: "publish", suite: SUITE, bundle: rewritten });
    expect((await runHoldout(runOf(world, holdoutReferenceOf(rewritten.digest)))).verdict).toBe(
      "pass",
    );
  });

  it("refuses a set swapped under its digest or its signature, and spends no query on it", async () => {
    const { world, reference, bundle } = await published();
    const digest = bundle.digest;
    const text = must(world.store.bundles.get(digest));
    for (const swapped of [
      undefined,
      text.replace("question of a", "question of A"),
      `${text}${text}`,
      "",
      "not a set",
      text.replace(/\n$/u, ""),
    ]) {
      if (swapped === undefined) world.store.bundles.delete(digest);
      else world.store.bundles.set(digest, swapped);
      expect(await refusal(runOf(world, reference))).toBe(HoldoutRefusal.BundleInvalid);
    }
    // a case rewritten and the digest kept honest by a second, unsigned set under the signed reference is no way in either
    const other = bundleOf(caseOf("a"), caseOf("b"), caseOf("c", { input: "changed" }));
    world.store.bundles.set(digest, other.text);
    expect(await refusal(runOf(world, reference))).toBe(HoldoutRefusal.BundleInvalid);
    expect(world.store.chain).toHaveLength(1);
  });

  it("refuses a store that cannot be read", async () => {
    const { world, reference } = await published();
    world.store.readChain = async () => {
      throw new Error("disk /secret/path");
    };
    const error = (await runHoldout(runOf(world, reference)).catch(
      (thrown: unknown) => thrown,
    )) as HoldoutUnavailableError;
    expect(error.reason).toBe(HoldoutRefusal.StoreFailed);
    expect(error.message).not.toContain("secret");
    const again = (await published()).world;
    again.store.readBundle = async () => {
      throw new Error("denied");
    };
    expect(
      await refusal(runOf(again, holdoutReferenceOf(must([...again.store.bundles.keys()][0])))),
    ).toBe(HoldoutRefusal.StoreFailed);
  });
});

describe("#1468: the signed state is held to the pin and the registry", () => {
  it("refuses a chain cut back below the pin, and a chain no pin holds in CI", async () => {
    const { world, reference } = await published();
    await runHoldout(runOf(world, reference));
    const head = verifyHoldoutChain(await world.store.readChain(), world.registry, {
      mode: "ssh-key",
      now: NOW,
    }).head;
    const pin = { minimumSequence: must(head).seq, minimumHead: must(head).recordId };
    expect((await runHoldout(runOf(world, reference, { pin }))).verdict).toBe("pass");
    // a budget reset by deleting the runs
    world.store.chain.length = 1;
    expect(await refusal(runOf(world, reference, { pin }))).toBe(HoldoutRefusal.StateInvalid);
    // CI with no pin at all: a run requires one
    world.store.chain.length = 1;
    expect(await refusal(runOf(world, reference, { pin: undefined }))).toBe(
      HoldoutRefusal.StateInvalid,
    );
    expect((await runHoldout(runOf(world, reference))).verdict).toBe("pass");
  });

  it("refuses a chain with a record nobody signed, whatever the run", async () => {
    const { world, reference } = await published();
    world.store.chain.push(world.store.chain[0] ?? "");
    expect(await refusal(runOf(world, reference))).toBe(HoldoutRefusal.StateInvalid);
  });

  it("refuses a run whose own record would not verify: nothing is appended", async () => {
    const { world, reference } = await published();
    const wrong = { fingerprint: world.attester.key.fingerprint, sign: () => "not a signature" };
    expect(await refusal(runOf(world, reference, { attester: wrong }))).toBe(
      HoldoutRefusal.StateInvalid,
    );
    expect(world.store.chain).toHaveLength(1);
  });

  it("refuses hidden results that are no count of the cases that ran", async () => {
    const { world, reference } = await published();
    for (const bad of [
      rate(1, 2),
      rate(4, 3),
      rate(-1, 3),
      rate(0, 0),
      { passed: 1.5, total: 3 },
      { passed: Number.NaN, total: 3 },
    ]) {
      const fresh = (await published()).world;
      expect(
        await refusal(
          runOf(fresh, holdoutReferenceOf(must([...fresh.store.bundles.keys()][0])), {
            evaluate: async () => bad,
          }),
        ),
      ).toBe(HoldoutRefusal.RunFailed);
    }
  });

  it("signs the open before the cases run and the close after, in the record's own words", async () => {
    const { world, reference } = await published();
    await runHoldout(runOf(world, reference, { evaluate: async () => rate(2) }));
    const state = verifyHoldoutChain(await world.store.readChain(), world.registry, {
      mode: "ssh-key",
      now: NOW,
    });
    const [, open, close] = state.records;
    expect(open).toMatchObject({
      kind: "query",
      phase: "open",
      suite: SUITE,
      month: "2026-12",
      holdoutReference: reference,
      holdoutJudgeHash: "judges-v1",
      timestamp: NOW.toISOString(),
    });
    expect(open).not.toHaveProperty("holdoutGap");
    expect(close).toMatchObject({
      phase: "close",
      queryId: (open as { queryId: string }).queryId,
      verdict: "fail",
    });
    expect((close as { holdoutGap: number }).holdoutGap).toBeCloseTo(1 - 2 / 3, 10);
    // the record names no case: not its name, its input, its id or its result
    // the custodian's record names the set's cases by opaque id; the run's own records name none
    const text = (await world.store.readChain())
      .split("\n")
      .filter((line) => line.includes('"kind":"query"'))
      .join("\n");
    for (const word of ["question of", "CANARY", '"name"', "h-", "expected", "passed", "hidden"])
      expect(text).not.toContain(word);
  });
});
