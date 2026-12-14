/**
 * #1606: overlapping calls of one runner share its policy — the guard stays on while any of them
 * runs, and a call is judged by its own async context alone. Controlled gates force the order the
 * load once produced: the first calls end before the later ones fetch.
 */
import http, { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Tool } from "../../src/index.js";
import { Text } from "../../src/dto/index.js";
import { LiveCallBlockedError, testUnit } from "../../src/testing/index.js";
import {
  blockNetwork,
  withBlockedNetwork,
  withTestNetwork,
  type NetworkPolicy,
} from "../../src/testing/network-guard.js";

interface Gate {
  readonly open: () => void;
  readonly passed: Promise<void>;
}

function gateOf(): Gate {
  let open = (): void => undefined;
  const passed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, passed };
}

/** Per url: the call reached its tool, and when it may fetch. */
const entered = new Map<string, Gate>();
const release = new Map<string, Gate>();
const gateAt = (gates: Map<string, Gate>, url: string): Gate => {
  const gate = gates.get(url);
  if (gate === undefined) throw new Error(`no gate for ${url}`);
  return gate;
};
const gatesFor = (urls: readonly string[]): void => {
  for (const url of urls) {
    entered.set(url, gateOf());
    release.set(url, gateOf());
  }
};

class FetchInputDto {
  @Text()
  url!: string;
}

class FetchOutputDto {
  @Text()
  body!: string;
}

@Tool({
  name: "gated-fetch-tool",
  description: "Fetches a url once its gate opens",
  input: FetchInputDto,
  output: FetchOutputDto,
  effect: "read-only",
})
class GatedFetchTool {
  async execute({ url }: FetchInputDto): Promise<FetchOutputDto> {
    gateAt(entered, url).open();
    await gateAt(release, url).passed;
    return { body: await (await fetch(url)).text() };
  }
}

let server: Server;
let origin = "";

beforeAll(async () => {
  server = createServer((_request, response) => response.end("local ok"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  origin = `http://127.0.0.1:${typeof address === "object" && address !== null ? String(address.port) : "0"}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const closedPolicy = (): NetworkPolicy => ({ allowed: [], onBlocked: () => undefined });

describe("#1606: overlapping calls keep the network guard on", () => {
  it("open, closed, open, closed — the first two end before the last two fetch", async () => {
    const urls = [1, 2, 3, 4].map((n) => `${origin}/${String(n)}`);
    gatesFor(urls);
    const open = testUnit(GatedFetchTool, { allowNetwork: ["localhost"] });
    const closed = testUnit(GatedFetchTool);
    const calls = urls.map((url, index) => (index % 2 === 0 ? open : closed)({ url }));
    await Promise.all(urls.map((url) => gateAt(entered, url).passed));

    gateAt(release, urls[0] ?? "").open();
    gateAt(release, urls[1] ?? "").open();
    const first = await Promise.allSettled(calls.slice(0, 2));
    gateAt(release, urls[2] ?? "").open();
    gateAt(release, urls[3] ?? "").open();
    const later = await Promise.allSettled(calls.slice(2));

    expect([...first, ...later].map((result) => result.status)).toEqual([
      "fulfilled",
      "rejected",
      "fulfilled",
      "rejected",
    ]);
    expect(later[1]).toEqual({ status: "rejected", reason: expect.any(LiveCallBlockedError) });
  });

  it("two calls of one closed runner: the second is blocked after the first ended", async () => {
    const urls = [`${origin}/a`, `${origin}/b`];
    gatesFor(urls);
    const closed = testUnit(GatedFetchTool);
    const [early, late] = urls.map((url) => closed({ url }));
    await Promise.all(urls.map((url) => gateAt(entered, url).passed));

    gateAt(release, urls[0] ?? "").open();
    await expect(early).rejects.toBeInstanceOf(LiveCallBlockedError);
    gateAt(release, urls[1] ?? "").open();

    await expect(late).rejects.toBeInstanceOf(LiveCallBlockedError);
  });

  it("one policy in two overlapping scopes: http.get stays guarded until both end", async () => {
    const policy = closedPolicy();
    const later = gateOf();
    const thrownBy = (get: () => unknown): unknown => {
      try {
        return get();
      } catch (error) {
        return error;
      }
    };
    const second = withBlockedNetwork(policy, async () => {
      await later.passed;
      return thrownBy(() => http.get(origin));
    });
    const first = await withBlockedNetwork(policy, () =>
      Promise.resolve(thrownBy(() => http.get(origin))),
    );
    later.open();

    expect(first).toBeInstanceOf(LiveCallBlockedError);
    expect(await second).toBeInstanceOf(LiveCallBlockedError);
  });

  it("a call outside any scope answers to the shared policies only, not to a test that allows it", async () => {
    const allowing: NetworkPolicy = { allowed: ["localhost"], onBlocked: () => undefined };
    const unblock = blockNetwork(allowing);
    try {
      await expect(fetch(origin)).rejects.toBeInstanceOf(LiveCallBlockedError);
      const shared = blockNetwork({
        allowed: ["127.0.0.1"],
        onBlocked: () => undefined,
        isShared: true,
      });
      try {
        expect(await (await fetch(origin)).text()).toBe("local ok");
      } finally {
        shared();
      }
    } finally {
      unblock();
    }
  });

  it("an unblock called twice releases its own hold once", async () => {
    const policy = closedPolicy();
    const first = blockNetwork(policy);
    const second = blockNetwork(policy);
    first();
    first();

    await expect(withBlockedNetwork(policy, () => fetch(origin))).rejects.toBeInstanceOf(
      LiveCallBlockedError,
    );
    second();
    expect(await (await fetch(origin)).text()).toBe("local ok");
  });

  it("a test body outside every scope answers to the one test running, and to none of two", async () => {
    const allowing: NetworkPolicy = { allowed: ["localhost"], onBlocked: () => undefined };
    const closed = closedPolicy();
    const bothRunning = gateOf();
    const firstTest = withTestNetwork(allowing, () => bothRunning.passed);
    // the body's fetch runs in this context, not in the test's scope: the one test is its owner
    expect(await (await fetch(origin)).text()).toBe("local ok");

    const secondTest = withTestNetwork(closed, () => bothRunning.passed);
    // two tests at once: whose call this is is unknown — blocked, though one of them allows it
    await expect(fetch(origin)).rejects.toBeInstanceOf(LiveCallBlockedError);
    bothRunning.open();
    await Promise.all([firstTest, secondTest]);
  });
});
