import type { QueuedRootExecution } from "../../infrastructure/root-execution-queue.repository.js";
import { minutes } from "../../units/index.js";
import { TEST_START } from "../clock.js";
import { rootOf } from "./erasure-collected-root.js";

/** What the payload of a personal root holds. */
export const PERSONAL = "input-of-a-person";

/** A root whose payload names a person, under a business key that runs out within the hour. */
export const personal = (id: string): QueuedRootExecution => ({
  ...rootOf(id),
  payload: JSON.stringify({ input: { text: PERSONAL } }),
  idempotencyKeyDigest: "key-of-a-person",
  fingerprint: "print",
  idempotencyExpiresAt: new Date(Date.parse(TEST_START) + minutes(30)),
});
