/** A seeded source of uniform numbers (mulberry32): the same seed is the same run on every machine. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** How many of `runs` independent draws at `rate` are events. */
export function eventsOf(random: () => number, runs: number, rate: number): number {
  let events = 0;
  for (let run = 0; run < runs; run += 1) if (random() < rate) events += 1;
  return events;
}
