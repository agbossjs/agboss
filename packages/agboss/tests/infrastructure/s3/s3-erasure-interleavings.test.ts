/**
 * #1400: a seeded search over the interleavings of saves, completions, sweeps and erasures on one bucket. Every request
 * waits twice — before the bucket applies it and before it is answered — and a seeded scheduler picks which goes on; in
 * half of the searches one actor dies at a random request, the request lost or applied and unanswered. After each run:
 * no byte that had landed when an erasure began is there when it reports success, no save wrote its file twice, no other
 * owner's file is gone, where nobody died the index names every file, and one more erasure, all quiet, leaves none of
 * the erased's bytes.
 *
 * A failure names its seeds. `S3_INTERLEAVING_FROM=<seed> S3_INTERLEAVING_SEEDS=1` runs one of them again, and a larger
 * number of seeds searches longer.
 */
import { describe, expect, it } from "vitest";
import type { ErasureTarget } from "../../../src/infrastructure/execution-erasure.js";
import type { NewFile } from "../../../src/infrastructure/file.repository.js";
import type { S3FileRepository } from "../../../src/infrastructure/s3/s3-file.repository.js";
import { fileOf, ms, NINE, ofText } from "../../../src/testing/contracts/file-contract-support.js";
import { PlainBucket } from "./s3-bucket.js";
import { at, OWNER, PREFIX, RUN, storeOn, TENANT, urlOf } from "./s3-world.js";

const FROM = Number(process.env.S3_INTERLEAVING_FROM ?? 1);
const SEEDS = Number(process.env.S3_INTERLEAVING_SEEDS ?? 150);
/** More steps than any run takes: a run that needs them is stuck. */
const MOST_STEPS = 20_000;

/** Numbers in [0, 1) that a seed decides (mulberry32). */
function rngOf(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Actors whose every step waits for the scheduler. */
class Schedule {
  readonly #waiting: (() => void)[] = [];
  #live = 0;
  /** How often the actor that went last goes on: a race needs one to do several steps while another waits. */
  readonly #burst: number;

  constructor(private readonly rng: () => number) {
    this.#burst = rng() * 0.9;
  }

  readonly turn = (): Promise<void> => new Promise((go) => this.#waiting.push(go));

  below(limit: number): number {
    return Math.floor(this.rng() * limit);
  }

  /** Starts an actor after a few turns; how it ends is its own matter. */
  start(work: () => Promise<unknown>): void {
    this.#live += 1;
    const turns = this.below(12);
    const run = async (): Promise<void> => {
      for (let n = 0; n < turns; n += 1) await this.turn();
      await work();
    };
    const ended = (): void => {
      this.#live -= 1;
    };
    run().then(ended, ended);
  }

  /** Runs the actors to their end, one step at a time; whether they got there. */
  async toEnd(): Promise<boolean> {
    for (let steps = 0; steps < MOST_STEPS; steps += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      if (this.#live === 0) return true;
      const last = this.#waiting.length - 1;
      const next = this.rng() < this.#burst ? last : this.below(this.#waiting.length);
      this.#waiting.splice(next, 1)[0]?.();
    }
    return false;
  }
}

/** The bucket as one actor sees it: each request waits for its turns, and the actor may die at its `dieAt`-th. */
function actorOn(
  bucket: PlainBucket,
  schedule: Schedule,
  death: { readonly dieAt: number; readonly isLost: boolean } = { dieAt: Infinity, isLost: false },
): S3FileRepository {
  let asked = 0;
  let written = 0;
  const dieAt = (request: number): void => {
    if (request >= death.dieAt) throw new Error("the process was killed");
  };
  return storeOn(async (input, init) => {
    asked += 1;
    const mine = asked;
    const url = urlOf(input);
    const method = init?.method ?? "GET";
    if (method === "PUT" && url.pathname.includes(`${PREFIX}files/`)) written += 1;
    if (written > 1) bucket.log.push(WROTE_TWICE);
    dieAt(mine - 1);
    await schedule.turn();
    if (death.isLost) dieAt(mine);
    const answer = bucket.apply(method, url, init);
    await schedule.turn();
    dieAt(mine);
    return answer;
  });
}

/** The line of the bucket's log for a save that asks to write its file again. */
const WROTE_TWICE = "a save wrote its file twice";

/** The files of the bucket that no entry of the index names. */
function unnamedIn(bucket: PlainBucket): readonly string[] {
  const keys = bucket.keys();
  const named = new Set(
    keys.filter((key) => key.startsWith(`${PREFIX}owners/`)).map((key) => key.split("/").at(-1)),
  );
  return keys.filter(
    (key) => key.startsWith(`${PREFIX}files/`) && !named.has(key.split("/").at(-1)),
  );
}

/** What the body of an index entry of the erased owner holds. */
const ERASED = JSON.stringify({ tenantId: RUN.tenantId, ownerId: RUN.ownerId });

interface Shape {
  readonly idOf: (n: number) => string;
  readonly isTenant: boolean;
  readonly isDeadly: boolean;
}

const kept = (tenantId: string, ownerId: string, text: string): NewFile =>
  fileOf({ tenantId, ownerId, fileId: `${ownerId}.0`, ...ofText(text) });
/** Files of others, whose ids and tenants start as the erased's do. */
const NEIGHBOURS = [kept("acme", "run-10", "K0"), kept("acme", "run-1.0", "K1")];
const OTHER_TENANT = kept("acm", "run-1", "K2");

/** The erased owner's file `n`: every other one with a ttl of its own. */
const fileAt = ({ idOf }: Shape, n: number, minute: number): NewFile => {
  const file = fileOf({ ...RUN, fileId: idOf(n), ...ofText(`PASSPORT${String(n)}`) });
  return { ...file, createdAt: at(minute), ...(n % 2 === 0 && { ttl: ms(1_000) }) };
};

/** What may go on beside the erasure, each picked by the seed or not. */
function worksOf(
  shape: Shape,
  rng: () => number,
): ((store: S3FileRepository) => Promise<unknown>)[] {
  const completed = { ...RUN, workflow: "wf", completedAt: NINE };
  const cutoffsByWorkflow = new Map(rng() < 0.5 ? [["wf", at(2)]] : []);
  const works = [0, 1, 2, 0].map(
    (n, k) => (store: S3FileRepository) => store.save(fileAt(shape, n, k + 1)),
  );
  return [
    ...works,
    (store: S3FileRepository) => store.markOwnerCompleted(completed),
    (store: S3FileRepository) => store.deleteExpired({ now: at(20), cutoffsByWorkflow }),
    (store: S3FileRepository) =>
      store.deleteOrphans({
        createdBefore: at(20),
        isLive: (owner) =>
          Promise.resolve(owner.ownerId !== RUN.ownerId || owner.tenantId !== RUN.tenantId),
      }),
  ].filter(() => rng() < 0.6);
}

const duelOf = (shape: Shape): ((store: S3FileRepository) => Promise<unknown>)[] => [
  (store) => store.save(fileAt(shape, 0, 0)),
  (store) => store.deleteByOwner(RUN),
];

/** One seed's run of a shape. */
class Run {
  readonly #broken = new Set<string>();
  readonly #rng: () => number;
  readonly #schedule: Schedule;
  readonly #bucket: PlainBucket;
  readonly #quiet: S3FileRepository;
  readonly #others: readonly NewFile[];
  /** A third of the runs is one save against one purge, nothing else: the narrowest races, which a crowd hides. */
  readonly #isDuel: boolean;

  constructor(
    seed: number,
    private readonly shape: Shape,
  ) {
    this.#rng = rngOf(seed);
    this.#schedule = new Schedule(this.#rng);
    this.#bucket = new PlainBucket({ pageSize: 1 + this.#schedule.below(3) });
    this.#quiet = storeOn(this.#bucket.fetcher);
    this.#others = shape.isTenant ? [OTHER_TENANT] : [...NEIGHBOURS, OTHER_TENANT];
    this.#isDuel = this.#rng() < 0.33;
  }

  /** What the run broke. */
  async broken(): Promise<readonly string[]> {
    await this.#fill();
    this.#startWorks();
    this.#startErasures();
    if (!(await this.#schedule.toEnd())) this.#broken.add("stuck");
    if (this.#bucket.log.includes(WROTE_TWICE)) this.#broken.add(WROTE_TWICE);
    if (!this.shape.isDeadly && unnamedIn(this.#bucket).length > 0)
      this.#broken.add("a file nothing names");
    await this.#eraseLast();
    return [...this.#broken];
  }

  get #target(): ErasureTarget {
    return this.shape.isTenant ? TENANT : OWNER;
  }

  /** What is in the bucket before the race. */
  async #fill(): Promise<void> {
    for (const file of this.#others) await this.#quiet.save(file);
    for (const n of [0, 1])
      if (!this.#isDuel && this.#rng() < 0.7) await this.#quiet.save(fileAt(this.shape, n, 0));
    // a save of before died between its file and its entry
    if (this.shape.isDeadly && this.#rng() < 0.2) this.#loseEntries();
    if (this.#rng() < 0.4)
      await this.#quiet.markOwnerCompleted({ ...RUN, workflow: "wf", completedAt: NINE });
  }

  #loseEntries(): void {
    for (const [key, { body }] of [...this.#bucket.objects])
      if (key.startsWith(`${PREFIX}owners/`) && Buffer.from(body).toString("utf8") === ERASED)
        this.#bucket.objects.delete(key);
  }

  #startWorks(): void {
    const works = this.#isDuel ? duelOf(this.shape) : worksOf(this.shape, this.#rng);
    const victim = this.shape.isDeadly ? this.#schedule.below(works.length) : -1;
    for (const [k, work] of works.entries()) {
      const dieAt = k === victim ? 1 + this.#schedule.below(8) : Infinity;
      const death = { dieAt, isLost: this.#rng() < 0.5 };
      this.#schedule.start(() => work(actorOn(this.#bucket, this.#schedule, death)));
    }
  }

  /** None in some runs: what a sweep alone leaves, an erasure beside it would hide. */
  #startErasures(): void {
    const erasures = this.#isDuel ? 0 : this.#schedule.below(3);
    for (let n = 0; n < erasures; n += 1)
      this.#schedule.start(async () => {
        const began = this.#bucket.log.length;
        await actorOn(this.#bucket, this.#schedule).eraseData(this.#target);
        for (const { body, landedAt } of this.#bucket.objects.values())
          if (landedAt <= began && Buffer.from(body).toString("utf8").includes("PASSPORT"))
            this.#broken.add("bytes that had landed outlived an erasure");
      });
  }

  /** One more erasure, all quiet: the others' files are there, the erased's are not. */
  async #eraseLast(): Promise<void> {
    await this.#quiet.eraseData(this.#target);
    for (const file of this.#others)
      if ((await this.#quiet.findBytes(file)) === undefined)
        this.#broken.add("another owner's file is gone");
    if (this.#bucket.holding("PASSPORT") > 0) this.#broken.add("bytes outlived the last erasure");
    if (this.#bucket.keys().includes(`${PREFIX}agboss-delete-probe`))
      this.#broken.add("the probe stayed");
  }
}

const NAMES = [
  ["<owner>.<n>", (n: number) => `run-1.${String(n)}`],
  ["history-<n>", (n: number) => `history-${String(n)}`],
] as const;

describe(`#1400: ${String(SEEDS)} random interleavings from seed ${String(FROM)}`, () => {
  for (const [named, idOf] of NAMES)
    for (const isTenant of [false, true])
      for (const isDeadly of [false, true])
        it(`files named ${named}, ${isTenant ? "a tenant's" : "an owner's"} erasure, ${isDeadly ? "one actor dies" : "nobody dies"}`, async () => {
          const failures: string[] = [];
          for (let seed = FROM; seed < FROM + SEEDS; seed += 1)
            for (const what of await new Run(seed, { idOf, isTenant, isDeadly }).broken())
              failures.push(`seed ${String(seed)}: ${what}`);

          expect(failures.join("\n")).toBe("");
        });
});
