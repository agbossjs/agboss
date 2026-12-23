/** The standard normal distribution (#1665): what a confidence level and a p-value are read from; no dependency, no state. */

const SQRT_TWO_PI = 2.506628274631;

/** The tail beyond `x` (`x >= 0`) as Hart's double-precision rational approximation (algorithm 5666) gives it. */
function upperTail(x: number): number {
  if (x > 37) return 0;
  const e = Math.exp((-x * x) / 2);
  if (x >= 7.07106781186547) {
    let b = x + 0.65;
    b = x + 4 / b;
    b = x + 3 / b;
    b = x + 2 / b;
    b = x + 1 / b;
    return e / b / SQRT_TWO_PI;
  }
  let numerator = 3.52624965998911e-2 * x + 0.700383064443688;
  for (const c of [
    6.37396220353165, 33.912866078383, 112.079291497871, 221.213596169931, 220.206867912376,
  ])
    numerator = numerator * x + c;
  let denominator = 8.83883476483184e-2 * x + 1.75566716318264;
  for (const c of [
    16.064177579207, 86.7807322029461, 296.564248779674, 637.333633378831, 793.826512519948,
    440.413735824752,
  ])
    denominator = denominator * x + c;
  return (e * numerator) / denominator;
}

/** `P(Z <= x)` for a standard normal `Z`. */
export function normalCdf(x: number): number {
  const tail = upperTail(Math.abs(x));
  return x > 0 ? 1 - tail : tail;
}

/**
 * The `x` with `P(Z <= x) = p`, found by bisection on `normalCdf` — a hundred halvings of `[-40, 40]`, so the same `p` is the
 * same `x` on every machine. A `p` outside the open interval `(0, 1)` is a `RangeError`.
 */
export function normalQuantile(p: number): number {
  if (!(p > 0 && p < 1))
    throw new RangeError(`a probability is strictly between 0 and 1, got ${String(p)}`);
  if (p === 0.5) return 0;
  let low = -40;
  let high = 40;
  for (let step = 0; step < 100; step += 1) {
    const middle = (low + high) / 2;
    if (normalCdf(middle) < p) low = middle;
    else high = middle;
  }
  return (low + high) / 2;
}
