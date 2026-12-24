import { ApplicationStoppingError } from "../core/errors.js";
import { waitOf } from "../infrastructure/clock.js";
import { seconds, type Milliseconds } from "../units/index.js";

/** The most a stop keeps for the interrupted step bodies (#367 S3). */
const MAX_SHUTDOWN_GRACE: Milliseconds = seconds(5);

/**
 * The part of a shutdown timeout kept for the step bodies its interrupted executions left running
 * (#367 S3): `min(seconds(5), 20 % of timeout)` — `seconds(25)` → `seconds(5)`, `seconds(10)` →
 * `seconds(2)`; the executions are interrupted at `timeout − grace`.
 */
export const shutdownGraceOf = (timeout: Milliseconds): Milliseconds =>
  waitOf(Math.min(MAX_SHUTDOWN_GRACE, Math.floor(timeout / 5)));

/** Why a stop interrupts the executions that still run: another take of their lease continues them. */
export const interruptionOf = (timeout: Milliseconds): ApplicationStoppingError =>
  new ApplicationStoppingError({
    message: `the app is stopping and its shutdown timeout (${String(timeout)} ms) is ending: the execution is interrupted — it stays running: the next take of its lease continues it (another instance, or this application once it starts again)`,
  });
