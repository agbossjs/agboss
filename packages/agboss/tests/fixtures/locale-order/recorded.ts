import { describeApplicationData } from "../../../src/describe/index.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { resumeSnapshotOf } from "../../../src/resume/resume-contracts.js";
import type { ResumeSnapshot } from "../../../src/resume/resume-snapshot.js";
import { execute } from "../../helpers/flow.js";
import { SharedCheckpointSaver, resetSharedDatabase } from "../../helpers/shared-infrastructure.js";
import { localeOrderApplication } from "./application.js";
import { deployed } from "./deploy.js";

/** What a checkpoint keeps under names the order goes into: the values by slot and what an undo is given. */
interface RecordedCheckpoint {
  readonly next: unknown;
  readonly scope: unknown;
  readonly compensations: unknown;
}

/** Everything of the frozen application that is hashed or stored under a sorted name. */
export interface Recorded {
  readonly configHashes: Readonly<Record<string, string>>;
  readonly snapshotHash: string;
  readonly snapshot: ResumeSnapshot;
  /** Every checkpoint up to the pause of the two workflows that wait for a person, oldest first. */
  readonly checkpoints: Readonly<Record<string, readonly RecordedCheckpoint[]>>;
}

const IDS_AND_TIMES = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|\d{4}-\d\d-\d\dT[\d:.]+Z/g;

/** The checkpoints in the shared store, the ids and times of the execution written as `<own>`. */
async function checkpoints(): Promise<readonly RecordedCheckpoint[]> {
  const found: RecordedCheckpoint[] = [];
  for await (const { checkpoint } of new SharedCheckpointSaver().list({ configurable: {} })) {
    const { next, scope, compensations } = checkpoint.channel_values;
    found.unshift({ next, scope, compensations });
  }
  return JSON.parse(JSON.stringify(found).replace(IDS_AND_TIMES, "<own>")) as RecordedCheckpoint[];
}

/** The checkpoints of one execution up to its pause: a finished one leaves none. */
async function paused(start: "NotesStart" | "PickStart"): Promise<readonly RecordedCheckpoint[]> {
  resetSharedDatabase();
  const pod = await deployed(new InMemoryDatabase(), "recorder");
  await execute(pod.app, pod[start], { topic: "t" });
  await pod.app.close();
  return checkpoints();
}

/** The hashes, the snapshot and the checkpoints of the frozen application, as this source writes them. */
export async function recorded(): Promise<Recorded> {
  const data = await describeApplicationData(localeOrderApplication().app);
  return {
    configHashes: Object.fromEntries(data.workflows.map((one) => [one.name, one.configHash])),
    snapshotHash: data.snapshotHash,
    snapshot: resumeSnapshotOf(data.application.name, data.workflows),
    checkpoints: { notes: await paused("NotesStart"), pick: await paused("PickStart") },
  };
}
