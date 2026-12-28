/**
 * In-process unit tests for `src/test/direct-proofs.ts` (`runJob`), `src/test/run-proofs.ts`, and `src/test/prove.ts`
 * (shard `cli-day2`).
 */
import { rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandContext } from "../../src/cli/context.js";
import type { ChildEnd } from "../../src/test/run-child.js";

const runChildMock = vi.fn<(...args: unknown[]) => Promise<ChildEnd>>();
const rethrowStopMock = vi.fn<(end: ChildEnd) => void>();
const loadApplicationClassMock = vi.fn<(...args: unknown[]) => Promise<unknown>>();
const workflowProofsMock = vi.fn<() => Record<string, unknown>>();
const applicationPathOfMock = vi.fn(() => ({ file: "/app/pay.application.ts" }));

vi.mock("../../src/test/run-child.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/test/run-child.js")>();
  return {
    ...actual,
    runChild: (...args: unknown[]) => runChildMock(...args),
    rethrowStop: (end: ChildEnd) => {
      rethrowStopMock(end);
    },
  };
});

vi.mock("@agboss/core/internal", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@agboss/core/internal")>();
  return {
    ...actual,
    loadApplicationClass: (...args: unknown[]) => loadApplicationClassMock(...args),
    workflowProofs: () => workflowProofsMock(),
  };
});

vi.mock("../../src/cli/application-path.js", () => ({
  applicationPathOf: () => applicationPathOfMock(),
}));

import { runJob, UNMOCKED } from "../../src/test/direct-proofs.js";
import { prove } from "../../src/test/prove.js";
import { runProofs } from "../../src/test/run-proofs.js";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("direct-proofs runJob and run-proofs", () => {
  const ctx = {} as CommandContext;

  const baseOpts = { vcr: undefined, node: undefined, fuzz: false, chaos: false };

  it("returns NOTHING_PROVED without running proofs when job is undefined", async () => {
    const forward = vi.fn();
    const got = await runJob(
      ctx,
      { root: "/app", env: {}, forward },
      undefined,
      { ...baseOpts, seed: 1, timeout: 5000, profile: undefined },
      performance.now(),
    );
    expect(got).toEqual({ fuzz: [], chaos: [], failures: [] });
    expect(forward).not.toHaveBeenCalled();
    expect(runChildMock).not.toHaveBeenCalled();
  });

  it("forwards UNMOCKED on chaos, computes remaining timeout (min 1 ms), handles missing/removed temp dir, and rethrows stop", async () => {
    const forward = vi.fn();
    const proved = { fuzz: [], chaos: [], failures: [] };
    runChildMock.mockImplementationOnce(async (call) => {
      const { argv, timeoutMs } = call as { argv: string[]; timeoutMs: number };
      expect(timeoutMs).toBe(1);
      const file = argv.at(-1) ?? "";
      expect(JSON.parse(argv.at(-2) ?? "")).toEqual({
        application: "/app/pay.application.ts",
        targets: "every",
        fuzz: false,
        chaos: true,
        proved: { fuzz: [], chaos: [] },
        seed: 7,
        profile: "test",
      });
      expect(dirname(file)).toMatch(/agboss-prove-/);
      writeFileSync(file, JSON.stringify({ proved }));
      rmSync(dirname(file), { recursive: true, force: true });
      return { status: 0, signal: null, timedOut: false, stoppedBy: "SIGTERM" };
    });
    await expect(
      runJob(
        ctx,
        { root: "/app", env: {}, forward },
        { targets: "every", fuzz: false, chaos: true, proved: { fuzz: [], chaos: [] } },
        { ...baseOpts, seed: 7, timeout: 10, profile: "test" },
        performance.now() - 100,
      ),
    ).rejects.toMatchObject({ code: "tests.failed" });
    expect(forward).toHaveBeenCalledWith(`${UNMOCKED}\n`);
    expect(rethrowStopMock).toHaveBeenCalledWith({
      status: 0,
      signal: null,
      timedOut: false,
      stoppedBy: "SIGTERM",
    });

    // positive remaining timeout and non-chaos skips UNMOCKED
    forward.mockClear();
    rethrowStopMock.mockClear();
    runChildMock.mockImplementationOnce(async (call) => {
      const { argv, timeoutMs } = call as { argv: string[]; timeoutMs: number };
      expect(timeoutMs).toBeGreaterThan(100);
      expect(timeoutMs).toBeLessThanOrEqual(5000);
      writeFileSync(argv.at(-1) ?? "", JSON.stringify({ proved }));
      return { status: 0, signal: null, timedOut: false, stoppedBy: undefined };
    });
    const res = await runJob(
      ctx,
      { root: "/app", env: {}, forward },
      { targets: "every", fuzz: true, chaos: false, proved: { fuzz: [], chaos: [] } },
      { ...baseOpts, seed: 7, timeout: 5000, profile: undefined },
      performance.now(),
    );
    expect(forward).not.toHaveBeenCalled();
    expect(rethrowStopMock).toHaveBeenCalledWith({
      status: 0,
      signal: null,
      timedOut: false,
      stoppedBy: undefined,
    });
    expect(res).toEqual(proved);

    // undefined timeout passes undefined
    runChildMock.mockImplementationOnce(async (call) => {
      const { argv, timeoutMs } = call as { argv: string[]; timeoutMs: number | undefined };
      expect(timeoutMs).toBeUndefined();
      writeFileSync(argv.at(-1) ?? "", JSON.stringify({ proved }));
      return { status: 0, signal: null, timedOut: false, stoppedBy: undefined };
    });
    expect(
      await runJob(
        ctx,
        { root: "/app", env: {}, forward },
        { targets: "every", fuzz: true, chaos: false, proved: { fuzz: [], chaos: [] } },
        { ...baseOpts, seed: 7, timeout: undefined, profile: undefined },
        performance.now(),
      ),
    ).toEqual(proved);

    // runProofs with normal dir cleanup
    runChildMock.mockImplementationOnce(async (call) => {
      const { argv } = call as { argv: string[] };
      writeFileSync(argv.at(-1) ?? "", JSON.stringify({ proved }));
      return { status: 0, signal: null, timedOut: false, stoppedBy: undefined };
    });
    expect(
      await runProofs(
        { application: "/app/pay.application.ts", targets: [], fuzz: false, chaos: false },
        { cwd: "/app", env: {}, timeoutMs: undefined, forward },
        ["entry.mjs"],
      ),
    ).toEqual(proved);

    // runChild rejecting leaves end undefined, so rethrowStop is not called
    rethrowStopMock.mockClear();
    runChildMock.mockRejectedValueOnce(new Error("spawn failed"));
    await expect(
      runProofs(
        { application: "/app/pay.application.ts", targets: [], fuzz: false, chaos: false },
        { cwd: "/app", env: {}, timeoutMs: undefined, forward },
        ["entry.mjs"],
      ),
    ).rejects.toThrow("spawn failed");
    expect(rethrowStopMock).not.toHaveBeenCalled();
  });
});

describe("prove: target mapping, defaults, typescript forwarding, and fuzz flag reporting", () => {
  class App {
    readonly kind = "app";
  }
  class WfOne {
    readonly kind = "one";
  }
  class WfTwo {
    readonly kind = "two";
  }

  it("handles targets='every', fallback name when running has another class, default proved, typescript option, and fuzz error flag", async () => {
    loadApplicationClassMock.mockResolvedValue(App);
    const fuzzWorkflow = vi.fn(() => Promise.reject(new Error("fuzz broke")));
    const verifyWorkflowRecovery = vi.fn(() => Promise.resolve([]));
    workflowProofsMock.mockReturnValue({
      workflowsOf: () => Promise.resolve([{ name: "wf-one", type: WfOne }]),
      workflowClassOf: () => Promise.resolve(WfTwo),
      fuzzWorkflow,
      verifyWorkflowRecovery,
    });

    const every = await prove({
      application: "/app/pay.ts",
      targets: "every",
      fuzz: true,
      chaos: false,
    });
    expect(loadApplicationClassMock).toHaveBeenCalledWith("/app/pay.ts", {});
    expect(loadApplicationClassMock.mock.calls[0]?.[1]).toStrictEqual({});
    expect(every.failures).toEqual([
      { file: "/app/pay.ts", test: "wf-one --fuzz", message: "fuzz broke" },
    ]);

    const named = await prove(
      {
        application: "/app/pay.ts",
        targets: [{ name: "fallback-wf", className: "WfTwo", file: "wf-two.ts" }],
        fuzz: true,
        chaos: true,
      },
      { typescript: true },
    );
    expect(loadApplicationClassMock).toHaveBeenLastCalledWith("/app/pay.ts", { typescript: true });
    expect(named.failures).toEqual([
      { file: "wf-two.ts", test: "fallback-wf --fuzz", message: "fuzz broke" },
    ]);
    expect(verifyWorkflowRecovery).toHaveBeenCalledTimes(1);

    // running name differs from target.name: proved lookup uses running name, not target.name
    fuzzWorkflow.mockClear();
    verifyWorkflowRecovery.mockClear();
    workflowProofsMock.mockReturnValue({
      workflowsOf: () => Promise.resolve([{ name: "computed-name", type: WfTwo }]),
      workflowClassOf: () => Promise.resolve(WfTwo),
      fuzzWorkflow,
      verifyWorkflowRecovery,
    });
    await prove({
      application: "/app/pay.ts",
      targets: [{ name: "source-name", className: "WfTwo", file: "wf-two.ts" }],
      fuzz: true,
      chaos: true,
      proved: { fuzz: ["computed-name"], chaos: [] },
    });
    expect(fuzzWorkflow).not.toHaveBeenCalled();
    expect(verifyWorkflowRecovery).toHaveBeenCalledTimes(1);

    // default proved lists are empty, so even a workflow named "Stryker was here" runs both proofs
    fuzzWorkflow.mockClear();
    verifyWorkflowRecovery.mockClear();
    workflowProofsMock.mockReturnValue({
      workflowsOf: () => Promise.resolve([{ name: "Stryker was here", type: WfOne }]),
      workflowClassOf: () => Promise.resolve(WfOne),
      fuzzWorkflow,
      verifyWorkflowRecovery,
    });
    await prove({
      application: "/app/pay.ts",
      targets: "every",
      fuzz: true,
      chaos: true,
    });
    expect(fuzzWorkflow).toHaveBeenCalledTimes(1);
    expect(verifyWorkflowRecovery).toHaveBeenCalledTimes(1);
  });
});
