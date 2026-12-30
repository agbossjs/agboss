/** The most the time of a text four times as long may grow: between the four of one pass and the sixteen of a reading that begins again at every character. */
export const NEAR_LINEAR = 10;

/** The processor time this process has used, in milliseconds. */
function processorTime(): number {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
}

/**
 * How many times longer `read` takes for the `long` text than for the `short` one, by the shortest of `rounds` readings of each, taken in
 * turns. In processor time: on a busy machine the clock on the wall also counts the turns of other processes, which fall into every
 * reading of the long text and may spare one of the short. A short reading under `measurable` milliseconds counts as that many.
 */
export function readingGrowth(
  read: (text: string) => void,
  texts: { readonly short: string; readonly long: string },
  { rounds, measurable }: { readonly rounds: number; readonly measurable: number },
): number {
  const timeOf = (text: string): number => {
    const start = processorTime();
    read(text);
    return processorTime() - start;
  };
  let [short, long] = [Infinity, Infinity];
  for (let round = 0; round < rounds; round += 1) {
    short = Math.min(short, timeOf(texts.short));
    long = Math.min(long, timeOf(texts.long));
  }
  return long / Math.max(short, measurable);
}
