import childProcess from "node:child_process";
import { createSocket } from "node:dgram";
import { register } from "node:module";
import { connect, createServer, type AddressInfo, type Server } from "node:net";
import { connect as connectTls } from "node:tls";
import { Worker } from "node:worker_threads";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TestEnvironment } from "../../src/testing/environment.js";
import { testWith } from "../../src/testing/index.js";
import { withTestNetwork, type NetworkPolicy } from "../../src/testing/network-guard.js";
import { runProcess } from "../helpers/process.js";
import { ListedStoresApplication } from "./fixtures/listed-stores/listed-stores.application.js";

/**
 * #1625: `testWith(App, { seal: true })` — a socket of the code's own, a process and a worker thread are refused as
 * `fetch` is; without it they are open, which is the boundary wiki/Testing.md names.
 */

let server: Server;
let port = 0;
const greeted: string[] = [];

beforeAll(async () => {
  server = createServer((socket) => {
    greeted.push("connected");
    socket.end("hello");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  ({ port } = server.address() as AddressInfo);
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

/** What a raw connection to the server says, or how it failed. */
const dialled = (open: () => ReturnType<typeof connect>): Promise<string> =>
  new Promise((resolve) => {
    open()
      .on("data", (chunk) => {
        resolve(chunk.toString());
      })
      .on("error", (error) => {
        resolve(error.message);
      });
  });
const tcp = (): Promise<string> => dialled(() => connect(port, "127.0.0.1"));

/** Runs `work` as a test's body does, and what was reported to the test. */
async function inTest(
  work: () => Promise<unknown>,
  { isSealed = true, allowed = [] }: { isSealed?: boolean; allowed?: readonly string[] } = {},
): Promise<readonly string[]> {
  const reported: string[] = [];
  const policy: NetworkPolicy = {
    allowed,
    isSealed,
    onBlocked: (error) => reported.push(error.message),
  };
  await withTestNetwork(policy, work);
  return reported;
}

describe("a sealed test", () => {
  it("a TCP, a TLS and a local socket fail as one whose peer is away, and the test is told", async () => {
    greeted.length = 0;
    const seen: string[] = [];

    const reported = await inTest(async () => {
      seen.push(await tcp());
      seen.push(await dialled(() => connectTls({ host: "db.internal", port: 5432 })));
      seen.push(await dialled(() => connect("/tmp/agboss-no-such.sock")));
    });

    expect(seen).toEqual([
      expect.stringContaining(`connect to 127.0.0.1:${String(port)}`),
      expect.stringContaining("connect to db.internal:5432"),
      expect.stringContaining("connect to /tmp/agboss-no-such.sock"),
    ]);
    expect(reported).toHaveLength(3);
    expect(reported[0]).toContain('allowNetwork: ["127.0.0.1"]');
    expect(reported[2]).not.toContain("allowNetwork");
    expect(greeted).toEqual([]);
  });

  it("a datagram, a process and a worker thread are refused where they are started", async () => {
    const reported = await inTest(() => {
      const socket = createSocket("udp4");
      expect(() => {
        socket.send("x", 53, "10.0.0.1");
      }).toThrow("UDP send");
      socket.close();
      // the synchronous ones too: each is refused before it starts, so none holds the event loop (#630)
      const starts: Readonly<Record<string, unknown>> = childProcess;
      for (const name of ["spawn", "fork", "exec", "spawnSync", "execSync", "execFileSync"])
        expect(() => (starts[name] as (command: string) => unknown)("node"), name).toThrow(
          "start a process",
        );
      expect(() => new Worker("0", { eval: true })).toThrow("start a worker thread");
      // its hooks run in the loader's own thread, where nothing is guarded
      expect(() => {
        register(new URL("data:text/javascript,"));
      }).toThrow("register code in the module loader's thread");
      return Promise.resolve();
    });

    expect(reported).toHaveLength(9);
  });

  it("a host of allowNetwork is reached", async () => {
    let said = "";

    const reported = await inTest(
      async () => {
        said = await tcp();
      },
      { allowed: ["localhost"] },
    );

    expect(said).toBe("hello");
    expect(reported).toEqual([]);
  });

  it("everything is as it was once the last sealed test ends, a failed one too", async () => {
    await expect(inTest(() => Promise.reject(new Error("the body failed")))).rejects.toThrow(
      "the body failed",
    );

    expect(await tcp()).toBe("hello");
    expect((await runProcess(process.execPath, ["-p", "1"])).stdout).toBe("1\n");
  });

  it("a test beside it that is not sealed keeps its own sockets", async () => {
    const said: string[] = [];

    await inTest(async () => {
      await inTest(async () => said.push(await tcp()), { isSealed: false });
      said.push(await tcp());
    });

    expect(said).toEqual(["hello", expect.stringContaining("connect to 127.0.0.1")]);
  });
});

describe("testWith", () => {
  it("is not sealed unless asked: a raw socket gets through", async () => {
    const open = await TestEnvironment.of(ListedStoresApplication, { storage: "listed" });
    const sealed = await TestEnvironment.of(ListedStoresApplication, {
      storage: "listed",
      seal: true,
    });

    expect(open.networkPolicy.isSealed).toBe(false);
    expect(sealed.networkPolicy.isSealed).toBe(true);
    expect(await inTest(tcp, { isSealed: false })).toEqual([]);
  });

  testWith(ListedStoresApplication, { storage: "listed", seal: true, allowNetwork: ["localhost"] })(
    "a sealed test runs its application, and reaches what it allows",
    async ({ app }) => {
      await app.ready();

      expect(await tcp()).toBe("hello");
    },
  );
});
