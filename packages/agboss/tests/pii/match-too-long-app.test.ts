/** Review 0.1.4: a match longer than its policy's `maxMatchLength` fails the mask closed on a running application and the log names the policy, never the text. */
import { beforeEach, expect } from "vitest";
import { MASK_FAILED } from "../../src/pii/detector-timeout.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import { logged, resetLogged } from "../helpers/log.js";
import {
  ExcludingAgent,
  ExcludingStart,
  observed,
  TooLongMatchApplication,
} from "./match-too-long.fixture.js";

const test = testWith(TooLongMatchApplication);
const SECRET = "alice@example.com";

beforeEach(() => {
  observed.reset();
  resetLogged();
});

test("the observer's events are MASK_FAILED and the warning names the policy, never the text", async ({
  app,
  mockModel,
}) => {
  mockModel(ExcludingAgent).thenReturn(replyWith(`seen ${SECRET}`));

  const result = await execute(app, ExcludingStart, { text: `mail ${SECRET}` });

  expect(result.status).toBe("finished");
  const events = JSON.stringify([observed.starts, observed.ends]);
  expect(events).not.toContain(SECRET);
  expect(events).toContain(MASK_FAILED);
  const told = logged.filter((entry) => entry.code === "pii.match-too-long");
  expect(told.length).toBeGreaterThan(0);
  expect(told[0]?.message).toContain("too-long-pii-policy");
  expect(JSON.stringify(told)).not.toContain(SECRET);
});
