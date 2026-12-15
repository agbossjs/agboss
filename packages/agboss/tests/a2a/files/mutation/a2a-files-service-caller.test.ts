/**
 * #1356 (shard `a2a-files`): whose share of the pool a `Files.read` of a file by url takes — its tenant's key and, inside it,
 * its owner's. Read from what the pool is handed, not from the timing of two reads: a fetch that named no caller would run
 * outside every tenant's and owner's share, and two reads raced on a loaded runner do not show it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Files } from "../../../../src/a2a/files/files.service.js";
import {
  callerKeyOf,
  FileFetchSlots,
  tenantKeyOf,
} from "../../../../src/a2a/files/a2a-file-slots.js";
import { ComponentOptions } from "../../../../src/components/component-options.js";
import { runInFrame } from "../../../../src/flow/context/frame.js";
import { fileLimitsOf } from "../../../../src/files/file-policy.js";
import { InMemoryDatabase } from "../../../../src/infrastructure/in-memory-database.js";
import { InMemoryFileRepository } from "../../../../src/infrastructure/in-memory-file.repository.js";
import { VirtualClock } from "../../../../src/testing/clock.js";
import { testFrame } from "../../../helpers/frame.js";
import type { FileHttpResponse } from "../../../../src/a2a/files/a2a-file-transport.js";

vi.mock("../../../../src/a2a/files/a2a-file-transport.js", async (original) => ({
  ...(await original<typeof import("../../../../src/a2a/files/a2a-file-transport.js")>()),
  httpsFileTransport: (): Promise<FileHttpResponse> =>
    Promise.resolve({
      status: 200,
      location: undefined,
      body: (async function* () {
        await Promise.resolve();
        yield new TextEncoder().encode("%PDF-1.4 a pdf");
      })(),
      cancel: () => undefined,
    }),
}));

const URL_FILE = { mediaType: "application/pdf", url: "https://f.example/a.pdf" };

afterEach(() => {
  vi.restoreAllMocks();
});

/** The callers the pool was handed while `ownerId` read a file by url in a frame of `tenantId`. */
async function callersOf(tenantId: string, ownerId: string | undefined) {
  vi.spyOn(ComponentOptions.none, "workflowFileLimits").mockReturnValue({
    ...fileLimitsOf(undefined),
    allowedOrigins: ["https://f.example"],
  });
  const run = vi.spyOn(FileFetchSlots.prototype, "run");
  const frame = testFrame();
  const tenant = Object.create(frame.execution.tenant, {
    tenantId: { value: tenantId, enumerable: true },
  }) as typeof frame.execution.tenant;
  const files = new Files(
    new InMemoryFileRepository(new InMemoryDatabase()),
    new VirtualClock(new Date("2026-01-05T09:00:00.000Z")),
    ComponentOptions.none,
  );

  await runInFrame({ ...frame, execution: { ...frame.execution, tenant, ownerId } }, () =>
    files.read(URL_FILE),
  );
  return run.mock.calls.map((call) => call[3]);
}

describe("#1356: a file by url read through the pool", () => {
  it("counts against its tenant's share and, inside it, its owner's", async () => {
    const callers = await callersOf("acme", "user-7");

    expect(callers).toEqual([
      { tenant: tenantKeyOf("acme"), owner: callerKeyOf("acme", "user-7") },
    ]);
    expect(callers).toEqual([{ tenant: '["acme"]', owner: '["acme","user-7"]' }]);
  });

  it("counts against its tenant's share alone when its execution has no owner", async () => {
    const callers = await callersOf("acme", undefined);

    expect(callers).toEqual([{ tenant: '["acme"]', owner: undefined }]);
  });
});
