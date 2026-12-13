/**
 * #1587: a test that holds its fork's event loop for 60 s makes vitest's worker→main RPC (`onTaskUpdate`: 60 s, fixed in
 * vitest 3, no option) time out — a shard with every test green and one "Timeout calling onTaskUpdate", naming nobody. The loop
 * is held by synchronous CPU work (a long parse, a glob matched in a loop, a lint run in process) that a loaded CI runner
 * stretches 5-7× past a laptop. This setup file names the culprit: a stall of 15 s or more is written to stderr with the
 * test that was running, so the next flake says which test to split, yield in or make async. It fails nothing.
 */
import { expect } from "vitest";

const BEAT_MS = 250;
const REPORT_AFTER_MS = 15_000;

let beat = performance.now();
const watch = setInterval(() => {
  const now = performance.now();
  const stalled = now - beat - BEAT_MS;
  beat = now;
  if (stalled >= REPORT_AFTER_MS) {
    const name = expect.getState().currentTestName ?? "(between tests)";
    const seconds = Math.round(stalled / 1000);
    process.stderr.write(
      `[loop-stall] the event loop was held ${String(seconds)} s in "${name}" (${expect.getState().testPath ?? "?"}): vitest's 60 s worker RPC deadline is near (#1587)\n`,
    );
  }
}, BEAT_MS);
watch.unref();
