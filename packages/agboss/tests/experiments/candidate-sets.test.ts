/**
 * #1665 (Q2): the workflow sets of the candidate profiles — checked before an experiment is activated, built when first needed,
 * kept by profile name, and closed once no open experiment uses them and the last run on them ended.
 */
import { describe, expect, it, vi } from "vitest";
import { CandidateSets, CandidateUnavailableError } from "../../src/experiments/candidate-sets.js";
import { ExperimentInvalidError } from "../../src/experiments/errors.js";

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
  const state: { open: ReadonlySet<string> | undefined } = { open };
  const looks: (() => void)[] = [];
  const source = {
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

  it("leave when no open experiment uses them, after the last run on them", async () => {
    const { sets, source, state, look } = rig(new Set(["economy", "terse"]));
    const gate = gateOf();
    const running = sets.use("economy", () => gate.promise);
    await sets.use("terse", () => Promise.resolve());
    await look();
    expect(sets.profiles).toEqual(["economy", "terse"]);

    state.open = new Set(["terse"]);
    await look();
    expect(sets.profiles).toEqual(["terse"]);
    expect(source.close).not.toHaveBeenCalled();

    gate.open();
    await running;
    await settled();
    expect(source.close.mock.calls).toEqual([[{ profile: "economy" }]]);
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
    const { sets, source, look } = rig(new Set());
    await sets.use("economy", () => Promise.resolve());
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
