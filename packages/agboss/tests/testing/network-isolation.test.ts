/**
 * #995 AC3: the unit runners and the modules block the network for their own calls only — runners
 * of tests running at once never see each other's hosts; a loopback server stays reachable.
 */
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Tool } from "../../src/index.js";
import { Text } from "../../src/dto/index.js";
import { LiveCallBlockedError, testUnit } from "../../src/testing/index.js";

class FetchInputDto {
  @Text()
  url!: string;
}

class FetchOutputDto {
  @Text()
  body!: string;
}

@Tool({
  name: "fetch-tool",
  description: "Fetches a url",
  input: FetchInputDto,
  output: FetchOutputDto,
  effect: "read-only",
})
class FetchTool {
  async execute({ url }: FetchInputDto): Promise<FetchOutputDto> {
    // yields to the event loop so that the calls of concurrent runners interleave
    await new Promise((resolve) => setTimeout(resolve, 1));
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

describe("#995 AC3: network isolation per runner", () => {
  it("a runner without allowNetwork blocks even the loopback, naming the host", async () => {
    const run = testUnit(FetchTool);

    await expect(run({ url: origin })).rejects.toBeInstanceOf(LiveCallBlockedError);
    await expect(run({ url: "https://example.com/" })).rejects.toThrow(/fetch to example.com/);
  });

  it("a runner that allows localhost reaches the loopback server", async () => {
    const run = testUnit(FetchTool, { allowNetwork: ["localhost"] });

    expect((await run({ url: origin })).output).toEqual({ body: "local ok" });
  });

  it("two runners called at once keep their own hosts: one reaches, the other is blocked", async () => {
    const open = testUnit(FetchTool, { allowNetwork: ["localhost"] });
    const closed = testUnit(FetchTool);

    const results = await Promise.allSettled([
      open({ url: origin }),
      closed({ url: origin }),
      open({ url: origin }),
      closed({ url: origin }),
    ]);

    expect(results.map((result) => result.status)).toEqual([
      "fulfilled",
      "rejected",
      "fulfilled",
      "rejected",
    ]);
    const failures = results.flatMap((result): unknown[] =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    expect(failures).toEqual([expect.any(LiveCallBlockedError), expect.any(LiveCallBlockedError)]);
  });

  it("outside a call the network is the process's again", async () => {
    const before = globalThis.fetch;
    await testUnit(FetchTool, { allowNetwork: ["localhost"] })({ url: origin });

    expect(globalThis.fetch).toBe(before);
    expect(await (await fetch(origin)).text()).toBe("local ok");
  });
});
