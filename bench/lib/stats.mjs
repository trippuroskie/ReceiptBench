/** Small statistics helpers. Every one of them returns null, never NaN, when there is no data. */

const numbers = (values) => (Array.isArray(values) ? values : []).filter(Number.isFinite);

/** @param {number[]} values @returns {number|null} */
export function mean(values) {
  const list = numbers(values);
  return list.length === 0 ? null : list.reduce((sum, value) => sum + value, 0) / list.length;
}

/** Sample standard deviation; null for fewer than two values. @param {number[]} values @returns {number|null} */
export function stdev(values) {
  const list = numbers(values);
  if (list.length < 2) return null;
  const centre = mean(list);
  return Math.sqrt(list.reduce((sum, value) => sum + (value - centre) ** 2, 0) / (list.length - 1));
}

/**
 * Percentile with linear interpolation between the two nearest values.
 * @param {number[]} values
 * @param {number} p 0..100
 * @returns {number|null}
 */
export function percentile(values, p) {
  const sorted = numbers(values).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const position = (Math.min(100, Math.max(0, p)) / 100) * (sorted.length - 1);
  const low = Math.floor(position);
  const high = Math.ceil(position);
  return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
}

/** @param {number[]} ms */
export function summariseLatency(ms) {
  const list = numbers(ms);
  return {
    n: list.length,
    mean: mean(list),
    stdev: stdev(list),
    min: percentile(list, 0),
    p50: percentile(list, 50),
    p95: percentile(list, 95),
    max: percentile(list, 100),
  };
}

/** mulberry32: a tiny seeded generator, so that the same job always prints the same interval. */
function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

/**
 * Percentile bootstrap interval of the mean. It redraws whole tasks, because attempts on the same
 * receipt resemble each other and are not independent evidence. With fewer than two tasks there is
 * nothing to redraw, so both ends are null rather than an interval that looks certain.
 * @param {number[][]} groups one array of scores per task
 * @param {{seed?: number, iterations?: number, level?: number}} [options]
 * @returns {{low: number|null, high: number|null}}
 */
export function bootstrapInterval(groups, { seed = 1, iterations = 2000, level = 0.95 } = {}) {
  const totals = (Array.isArray(groups) ? groups : []).map(numbers).filter((group) => group.length > 0)
    .map((group) => ({ sum: group.reduce((sum, value) => sum + value, 0), count: group.length }));
  if (totals.length < 2) return { low: null, high: null };
  const random = seededRandom(seed);
  const means = Array.from({ length: iterations }, () => {
    let sum = 0;
    let count = 0;
    for (let draw = 0; draw < totals.length; draw += 1) {
      const group = totals[Math.floor(random() * totals.length)];
      sum += group.sum;
      count += group.count;
    }
    return sum / count;
  });
  const tail = ((1 - level) / 2) * 100;
  return { low: percentile(means, tail), high: percentile(means, 100 - tail) };
}
