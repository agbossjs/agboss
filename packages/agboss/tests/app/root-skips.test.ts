/**
 * #1689: what a root worker's look tells of the roots it passed over for a codec it cannot read — the log entry's code, its
 * words and its attributes, and nothing for a store that cannot say or a look that skipped none.
 */
import { describe, expect, it, vi } from "vitest";
import { SKIPS_PER_LOOK, SkipsTold, skipsLogged } from "../../src/app/remote/root-skips.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";

const NOW = new Date("2026-01-05T09:00:10Z");
const CODECS = { known: ["zstd"], giveUpBefore: new Date("2026-01-05T08:50:00Z") };

const row = (id: string, over: Partial<QueuedRootExecution> = {}): QueuedRootExecution => ({
  tenantId: "acme",
  executionId: id,
  threadId: "t-9",
  workflow: "wf",
  start: "s",
  status: ExecutionRecordStatus.Queued,
  payload: "{}",
  tenantWeight: 1,
  queuedAt: new Date("2026-01-05T09:00:00Z"),
  payloadCodec: "foreign-1",
  ...over,
});

function rig(answer: { count: number; rows: QueuedRootExecution[] } | undefined) {
  const warn = vi.fn();
  const codecBlocked = vi.fn(() => Promise.resolve(answer));
  const queue = answer === undefined ? {} : { codecBlocked };
  return {
    warn,
    codecBlocked,
    parts: {
      queue,
      clock: { now: () => NOW },
      log: { info: vi.fn(), warn, error: vi.fn() },
    } as never,
  };
}

describe("#1689: skipsLogged", () => {
  it("tells each unread root: the code, its words naming root, codec and thread, and its attributes", async () => {
    const made = rig({
      count: 3,
      rows: [row("r-1"), row("r-2", { threadId: "t-8", payloadCodec: "other" })],
    });

    await skipsLogged(made.parts, CODECS);

    expect(made.codecBlocked).toHaveBeenCalledWith(CODECS, SKIPS_PER_LOOK);
    expect(made.warn).toHaveBeenCalledTimes(2);
    expect(made.warn).toHaveBeenNthCalledWith(
      1,
      "root-queue.codec-skipped",
      'root r-1 is left to a worker that reads codec "foreign-1": this one has no decoder for it (later roots of thread t-9 wait behind it)',
      {
        executionId: "r-1",
        tenantId: "acme",
        attributes: { codec: "foreign-1", threadId: "t-9", waitedMs: 10_000, skipped: 3 },
      },
    );
    expect(made.warn).toHaveBeenNthCalledWith(
      2,
      "root-queue.codec-skipped",
      expect.stringContaining('codec "other"'),
      expect.objectContaining({ executionId: "r-2" }),
    );
  });

  it("a row with no codec id in it is told as unknown, not as undefined", async () => {
    const made = rig({ count: 1, rows: [row("r-1", { payloadCodec: undefined })] });

    await skipsLogged(made.parts, CODECS);

    expect(made.warn.mock.calls[0]?.[1]).toContain('codec "?"');
    expect(made.warn.mock.calls[0]?.[2]).toMatchObject({ attributes: { codec: "" } });
  });

  it("tells nothing when the store has no `codecBlocked`, and nothing when it says no root was skipped", async () => {
    const none = rig(undefined);
    await expect(skipsLogged(none.parts, CODECS)).resolves.toBeUndefined();
    expect(none.warn).not.toHaveBeenCalled();

    // a count of none stands over rows the store names: nothing was skipped
    const zero = rig({ count: 0, rows: [row("r-1")] });
    await skipsLogged(zero.parts, CODECS);
    expect(zero.warn).not.toHaveBeenCalled();
  });

  it("tells a root once across looks, and again after a look that skipped none", async () => {
    const made = rig({ count: 1, rows: [row("r-1")] });
    const told = new SkipsTold();

    await skipsLogged(made.parts, CODECS, told);
    await skipsLogged(made.parts, CODECS, told);
    expect(made.warn).toHaveBeenCalledTimes(1);

    made.codecBlocked.mockResolvedValueOnce({ count: 0, rows: [] });
    await skipsLogged(made.parts, CODECS, told);
    await skipsLogged(made.parts, CODECS, told);
    expect(made.warn).toHaveBeenCalledTimes(2);
  });

  it("tells the count again when it doubled behind the same first roots, and not at a smaller growth", async () => {
    const rows = [row("r-1")];
    const made = rig({ count: 10, rows });
    const told = new SkipsTold();
    const look = async (count: number): Promise<number> => {
      made.codecBlocked.mockResolvedValueOnce({ count, rows });
      await skipsLogged(made.parts, CODECS, told);
      return made.warn.mock.calls.length;
    };

    expect(await look(10)).toBe(1);
    expect(await look(19)).toBe(1);
    expect(await look(20)).toBe(2);
    expect(made.warn).toHaveBeenLastCalledWith(
      "root-queue.codec-skipped-count",
      "20 roots are left to workers that read their codec: this one has no decoder for them (10 when last told)",
      { attributes: { skipped: 20, before: 10 } },
    );
    expect(await look(39)).toBe(2);
    // it went down: a new growth is measured from there
    expect(await look(5)).toBe(2);
    expect(await look(10)).toBe(3);
  });

  it("a root that takes the place of a read one is told, with the count of now", async () => {
    const made = rig({ count: 4, rows: [row("r-1")] });
    const told = new SkipsTold();
    await skipsLogged(made.parts, CODECS, told);

    made.codecBlocked.mockResolvedValueOnce({ count: 8, rows: [row("r-2")] });
    await skipsLogged(made.parts, CODECS, told);
    // eight were told with r-2: the same eight say nothing more
    made.codecBlocked.mockResolvedValueOnce({ count: 8, rows: [row("r-2")] });
    await skipsLogged(made.parts, CODECS, told);

    expect(made.warn.mock.calls.map(([code]) => code as string)).toEqual([
      "root-queue.codec-skipped",
      "root-queue.codec-skipped",
    ]);
  });
});
