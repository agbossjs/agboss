/**
 * #1665 (Q2): the workflow sets of the candidate profiles — checked before an experiment is activated, built when first needed,
 * kept by profile name, and closed once no open experiment uses them and the last run on them ended.
 */
import { describe, expect, it, vi } from "vitest";
import {
  CandidateSets,
  CandidateUnavailableError,
  UNAVAILABLE_FOR,
  UNUSED_FOR,
} from "../../src/experiments/candidate-sets.js";
import { ExperimentInvalidError } from "../../src/experiments/errors.js";
import { seconds } from "../../src/units/index.js";

interface Gate {
  readonly promise: Promise<void>;
  readonly open: () => void;
}

function gateOf(): Gate {
  let open = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** Lets every promise already settled run its continuations. */
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

function rig(open: ReadonlySet<string> | undefined = new Set()) {
  const state: { open: ReadonlySet<string> | undefined; at: number } = { open, at: 0 };
  const looks: (() => void)[] = [];
  const source = {
    now: vi.fn(() => new Date(state.at)),
    check: vi.fn((_profile: string) => Promise.resolve()),
    build: vi.fn((profile: string) => Promise.resolve({ profile })),
    close: vi.fn((_set: { profile: string }) => Promise.resolve()),
    inUse: vi.fn(() => Promise.resolve(state.open)),
    sleep: vi.fn(
      (signal: AbortSignal) =>
        new Promise<void>((resolve) => {
          looks.push(resolve);
          signal.addEventListener("abort", () => {
            resolve();
          });
        }),
    ),
    warn: vi.fn((_text: string) => undefined),
  };
  const look = async () => {
    looks.shift()?.();
    await settled();
  };
  return { sets: new CandidateSets(source), source, state, look };
}

describe("the sets of the candidate profiles", () => {
  it("are built once, when first used, whoever asks at the same time", async () => {
    const { sets, source } = rig();
    expect(source.build).not.toHaveBeenCalled();

    const used = await Promise.all([
      sets.use("economy", (set) => Promise.resolve(set)),
      sets.use("economy", (set) => Promise.resolve(set)),
      sets.use("terse", (set) => Promise.resolve(set)),
    ]);

    expect(used.map((set) => set.profile)).toEqual(["economy", "economy", "terse"]);
    expect(used[0]).toBe(used[1]);
    expect(source.build.mock.calls).toEqual([["economy"], ["terse"]]);
    expect(sets.profiles).toEqual(["economy", "terse"]);
  });

  it("name the profiles whose build failed for a minute, and none once one was built", async () => {
    const { sets, source, state } = rig();
    const use = (profile: string) => sets.use(profile, () => Promise.resolve()).catch(() => "no");
    source.build.mockRejectedValueOnce(new Error("no key"));
    await use("economy");
    await use("terse");
    expect(sets.unavailable).toEqual(["economy"]);

    state.at = UNAVAILABLE_FOR - 1;
    expect(sets.unavailable).toEqual(["economy"]);
    state.at = UNAVAILABLE_FOR;
    expect(sets.unavailable).toEqual([]);

    source.build.mockRejectedValueOnce(new Error("no key"));
    await use("other");
    expect(sets.unavailable).toEqual(["other"]);
    await use("other");
    expect(sets.unavailable).toEqual([]);
  });

  it("that failed are told to the others until one is built, and tried again without a root that asks", async () => {
    const { sets, source, state, look } = rig(new Set(["economy"]));
    source.build.mockRejectedValue(new Error("no key"));
    await sets.use("economy", () => Promise.resolve()).catch(() => undefined);
    expect(sets.refused).toEqual(["economy"]);

    state.at = UNAVAILABLE_FOR - 1;
    await look();
    expect(source.build).toHaveBeenCalledOnce();
    state.at = UNAVAILABLE_FOR;
    await look();
    expect(source.build).toHaveBeenCalledTimes(2);
    // failed now: no claim asks for it for another minute
    expect([sets.refused, sets.unavailable]).toEqual([["economy"], ["economy"]]);

    source.build.mockResolvedValue({ profile: "economy" });
    state.at = 2 * UNAVAILABLE_FOR;
    await look();
    expect([sets.refused, sets.profiles]).toEqual([[], ["economy"]]);
  });

  it("that failed are forgotten once no open experiment uses them and no tree asked again", async () => {
    const { sets, source, state, look } = rig(new Set());
    source.build.mockRejectedValue(new Error("no key"));
    await sets.use("economy", () => Promise.resolve()).catch(() => undefined);
    state.at = UNAVAILABLE_FOR;
    await look();
    expect(sets.refused).toEqual([]);
    expect(source.build).toHaveBeenCalledOnce();
  });

  it("are not kept when the build failed: the next run builds again", async () => {
    const { sets, source } = rig();
    source.build.mockRejectedValueOnce(new Error("no MCP server"));

    const failed = sets.use("economy", () => Promise.resolve());
    await expect(failed).rejects.toBeInstanceOf(CandidateUnavailableError);
    await expect(failed).rejects.toThrow(
      'the profile "economy" could not be started: no MCP server',
    );
    expect(sets.profiles).toEqual([]);
    expect(await sets.use("economy", (set) => Promise.resolve(set.profile))).toBe("economy");
  });

  it("are checked without being built, and the refusal names the profile and its reason", async () => {
    const { sets, source } = rig();
    source.check.mockImplementation((profile) =>
      profile === "ghost" ? Promise.reject(new Error("no such profile")) : Promise.resolve(),
    );

    await sets.validate(["economy", "economy"]);
    const refused = sets.validate(["economy", "ghost"]);

    await expect(refused).rejects.toBeInstanceOf(ExperimentInvalidError);
    await expect(refused).rejects.toThrow(
      '[experiment.invalid] the profile "ghost" cannot be run: no such profile',
    );
    expect(source.check.mock.calls).toEqual([["economy"], ["economy"], ["ghost"]]);
    expect(source.build).not.toHaveBeenCalled();
  });

  it("leave when no open experiment uses them and none ran on them for a while", async () => {
    const { sets, source, state, look } = rig(new Set(["economy", "terse"]));
    const gate = gateOf();
    const running = sets.use("economy", () => gate.promise);
    await sets.use("terse", () => Promise.resolve());
    await look();
    expect(sets.profiles).toEqual(["economy", "terse"]);

    // the variant ended: the tree that runs keeps its set, however long, and its children are claimed for it
    state.open = new Set(["terse"]);
    state.at = 10 * UNUSED_FOR;
    await look();
    expect(sets.profiles).toEqual(["economy", "terse"]);

    gate.open();
    await running;
    state.at += UNUSED_FOR - 1;
    await look();
    expect(sets.profiles).toEqual(["economy", "terse"]);
    expect(source.close).not.toHaveBeenCalled();

    state.at += 1;
    await look();
    expect(sets.profiles).toEqual(["terse"]);
    await settled();
    expect(source.close.mock.calls).toEqual([[{ profile: "economy" }]]);
  });

  it("are built once for a tree of an ended variant that every sweep looks at", async () => {
    const { sets, source, state, look } = rig(new Set());
    for (let sweeps = 0; sweeps < 10; sweeps += 1) {
      state.at += seconds(30);
      await sets.use("economy", () => Promise.resolve());
      await look();
    }
    expect(source.build).toHaveBeenCalledOnce();
    expect(source.close).not.toHaveBeenCalled();
  });

  it("stay when the open experiments cannot be told", async () => {
    const { sets, source, state, look } = rig(undefined);
    state.open = undefined;
    await sets.use("economy", () => Promise.resolve());
    await look();
    expect(sets.profiles).toEqual(["economy"]);

    source.inUse.mockRejectedValueOnce(new Error("the store is down"));
    await look();
    expect(sets.profiles).toEqual(["economy"]);
    expect(source.warn).toHaveBeenCalledExactlyOnceWith(
      "the unused profile sets were not looked for: the store is down",
    );
  });

  it("are looked at only while there is one", async () => {
    const { sets, source, state, look } = rig(new Set());
    await sets.use("economy", () => Promise.resolve());
    state.at = UNUSED_FOR;
    await look();
    expect(sets.profiles).toEqual([]);
    expect(source.sleep).toHaveBeenCalledOnce();

    await sets.use("terse", () => Promise.resolve());
    expect(source.sleep).toHaveBeenCalledTimes(2);
  });

  it("close with the instance, each after its last run, and run nothing more", async () => {
    const { sets, source } = rig(new Set(["economy"]));
    const gate = gateOf();
    const running = sets.use("economy", () => gate.promise);
    await settled();
    const visited: string[] = [];
    await sets.each((set) => {
      visited.push(set.profile);
    });
    expect(visited).toEqual(["economy"]);

    let isClosed = false;
    const closing = sets.close().then(() => {
      isClosed = true;
    });
    await settled();
    expect(isClosed).toBe(false);
    await expect(sets.use("terse", () => Promise.resolve())).rejects.toThrow(
      'the instance is closed: the profile "terse" is not run',
    );

    gate.open();
    await running;
    await closing;
    expect(source.close).toHaveBeenCalledOnce();
  });

  it("warn of a set that does not close", async () => {
    const { sets, source } = rig();
    source.close.mockRejectedValueOnce(new Error("a hook failed"));
    await sets.use("economy", () => Promise.resolve());
    await sets.close();
    expect(source.warn).toHaveBeenCalledExactlyOnceWith(
      'the set of the profile "economy" was not closed: a hook failed',
    );
  });
});

describe("#1609: a candidate set at its edges", () => {
  it("says by its name and its cause why a profile is not run", async () => {
    const { sets, source } = rig();
    const cause = new Error("no key");
    source.build.mockRejectedValueOnce(cause);

    const refusal = await sets
      .use("economy", () => Promise.resolve())
      .catch((error: unknown) => error);

    expect(refusal).toMatchObject({ name: "CandidateUnavailableError", cause });
  });

  it("closes after the last of the runs on it, not after the first", async () => {
    const { sets, source } = rig();
    const [first, last] = [gateOf(), gateOf()];
    const runs = [
      sets.use("economy", () => first.promise),
      sets.use("economy", () => last.promise),
    ];
    await settled();

    const closed = sets.close();
    first.open();
    await runs[0];
    await settled();
    expect(source.close).not.toHaveBeenCalled();

    last.open();
    await closed;
    expect(source.close).toHaveBeenCalledTimes(1);
  });

  it("is not visited when it could not be built", async () => {
    const { sets, source } = rig();
    source.build.mockRejectedValueOnce(new Error("no key"));
    const used = sets.use("economy", () => Promise.resolve()).catch(() => "no");
    const visit = vi.fn();

    await sets.each(visit);

    expect(await used).toBe("no");
    expect(visit).not.toHaveBeenCalled();
  });

  it("is let go once it is closed", async () => {
    const { sets, source, state } = rig();
    await sets.use("economy", () => Promise.resolve());
    state.at = UNUSED_FOR;
    await sets.evictUnused();
    await settled();
    expect(source.close).toHaveBeenCalledTimes(1);

    const all = vi.spyOn(Promise, "all");
    await sets.close();
    const [waited] = all.mock.calls[0] ?? [];
    all.mockRestore();

    expect([...(waited as Iterable<unknown>)]).toEqual([]);
  });
});
