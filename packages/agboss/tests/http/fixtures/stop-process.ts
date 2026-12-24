import { Clock, SystemClock } from "../../../src/infrastructure/clock.js";
import type { AppHttpOptions } from "../../../src/http/app-http-types.js";
import { createAppHttpHandler } from "../../../src/http/app-http-handler.js";
import { serveAppHttp } from "../../../src/http/app-http-server.js";
import { ms } from "../../../src/units/index.js";
import { report } from "../../helpers/child-channel.js";
import { fakeApp } from "./fake-app.js";

/**
 * A process that serves one webhook and is stopped by a real signal, on the system's clock (#1617). Nothing of its own holds the
 * event loop: a wait of the drain that does not either is one the process exits in the middle of.
 */

const [mode = "", drainMs = "2000"] = process.argv.slice(2);
const clock = new SystemClock();
const { app, logged } = fakeApp();
const resolveFake = app.resolve.bind(app);
app.resolve = ((token: unknown) =>
  token === Clock ? clock : resolveFake(token as never)) as typeof app.resolve;

const events: string[] = [];
const step = (name: string): void => {
  events.push(name);
};
app.close = async () => {
  step("app.close began");
  await clock.sleep(ms(50));
  step("app.close ended");
};
process.on("exit", (code) => {
  // the channel is written at once: nothing after this turn is
  process.send?.({ events, code, logged: logged.map((entry) => entry.code) });
});

let work: Promise<void> = Promise.resolve();
const options: AppHttpOptions = {
  drainTimeout: ms(Number(drainMs)),
  preStopDrainDelay: ms(mode === "pre-stop" ? 200 : 0),
  webhooks: [
    {
      path: "/w",
      listener: {
        kind: "raw-body",
        handle: () => {
          work = clock.sleep(ms(300)).then(() => {
            step("turn finished");
          });
          return Promise.resolve({ status: 200 });
        },
        settled: () => (mode === "never" ? new Promise<void>(() => undefined) : work),
      },
    },
  ],
};

if (mode === "handler-drain") {
  const handler = createAppHttpHandler(app, options);
  await handler.fetch(new Request("http://adapter.test/w", { method: "POST", body: "x" }));
  void handler.drain().then(() => {
    step("drained");
  });
} else {
  const server = await serveAppHttp(app, { ...options, port: 0, host: "127.0.0.1" });
  await report({ port: server.port });
}
