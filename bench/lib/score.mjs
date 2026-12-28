/**
 * Compares one extraction with the checked answer for that receipt.
 *
 * @typedef {import('./parse.mjs').Extraction} Extraction
 * @typedef {import('./parse.mjs').LineItem} LineItem
 * @typedef {{score: number|null, expected: unknown, actual: unknown, applies: boolean}} FieldScore
 * @typedef {{expected: LineItem, actual: LineItem, priceOk: boolean, quantityOk: boolean, nameScore: number, merged?: boolean}} ItemMatch
 * @typedef {{score: number, matched: ItemMatch[], missing: LineItem[], extra: LineItem[]}} ItemsScore
 * @typedef {{accuracy: number, billExact: boolean, fields: Record<string, FieldScore>, items: ItemsScore}} Score
 */
import { normaliseDate } from './parse.mjs';

export const WEIGHTS = {
  items: 0.45, total: 0.2, tax: 0.1, subtotal: 0.05, gratuity: 0.05, merchant: 0.05, date: 0.05, place: 0.05,
};

// Pair scores are whole millionths, so sums are exact and a perfect bill is exactly 1.
const POINTS = 1_000_000;
const PRICE_POINTS = 0.5 * POINTS;
const QUANTITY_POINTS = 0.2 * POINTS;
const NAME_POINTS = 0.3 * POINTS;
const MIN_NAME_SCORE = 0.5;
const SAME_NAME_SCORE = 0.85;
const MAX_NAME_LENGTH = 120;

const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);

/**
 * Whole cents, or null when there is no amount. toPrecision removes float noise first: 1.005 * 100
 * is 100.49999999999999.
 * @param {unknown} amount
 * @returns {number|null}
 */
export function toCents(amount) {
  if (!isNumber(amount)) return null;
  const cents = Number((Math.abs(amount) * 100).toPrecision(12));
  return (Math.sign(amount) * Math.round(cents)) || 0;
}

/** Lower case, no accents or punctuation, single spaces. */
export function normaliseText(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/['’`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function editDistance(a, b) {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let row = 1; row <= a.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= b.length; column += 1) {
      const swap = previous[column - 1] + (a[row - 1] === b[column - 1] ? 0 : 1);
      current.push(Math.min(swap, previous[column] + 1, current[column - 1] + 1));
    }
    previous = current;
  }
  return previous[b.length];
}

/** 0..1 likeness of two texts that are already normalised. */
function likeness(a, b) {
  if (a === '' || b === '') return 0;
  if (a === b) return 1;
  const [left, right] = [a.slice(0, MAX_NAME_LENGTH), b.slice(0, MAX_NAME_LENGTH)];
  return 1 - editDistance(left, right) / Math.max(left.length, right.length);
}

/** 0..1 likeness of two names, ignoring case, accents, punctuation and spacing. */
export const similarity = (a, b) => likeness(normaliseText(a), normaliseText(b));

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Lines in a fixed order, so that ties in the alignment never depend on how a model ordered them.
 */
function toLines(items) {
  if (!Array.isArray(items)) return [];
  return items.filter((item) => item !== null && typeof item === 'object').map((item, index) => ({
    index,
    item,
    name: normaliseText(item.item),
    cents: toCents(item.price),
    quantity: isNumber(item.quantity) ? item.quantity : 1,
  })).sort((a, b) => compareText(a.name, b.name) || (a.cents ?? 0) - (b.cents ?? 0)
    || a.quantity - b.quantity || compareText(String(a.item.item), String(b.item.item)));
}

const sameQuantity = (a, b) => Math.abs(a - b) < 1e-6;

/** Groups lines that are the same product at the same unit price. */
function groupLines(lines) {
  const groups = new Map();
  for (const line of lines) {
    if (line.name === '' || line.cents === null || !(line.quantity > 0)) continue;
    const unit = Number((line.cents / line.quantity).toPrecision(9));
    const key = `${unit}|${line.name}`;
    const group = groups.get(key) ?? { key, unit, name: line.name, lines: [], cents: 0, quantity: 0 };
    group.lines.push(line);
    group.cents += line.cents;
    group.quantity += line.quantity;
    groups.set(key, group);
  }
  return [...groups.values()];
}

const splitOf = (group) => group.lines.map((line) => line.quantity).sort((a, b) => a - b).join('+');

/**
 * Pairs groups that hold the same product, count and money but are split over a different number of
 * lines, e.g. two "Beer 7.00" lines against one "Beer x2 14.00". Both ways of writing it split the
 * bill the same, so neither is a mistake.
 */
function pairMergedGroups(expectedLines, actualLines) {
  const actualGroups = groupLines(actualLines);
  const candidates = [];
  for (const expected of groupLines(expectedLines)) {
    for (const actual of actualGroups) {
      if (expected.cents !== actual.cents || !sameQuantity(expected.quantity, actual.quantity)) continue;
      if (splitOf(expected) === splitOf(actual)) continue;
      const nameScore = likeness(expected.name, actual.name);
      if (nameScore >= SAME_NAME_SCORE) candidates.push({ expected, actual, nameScore });
    }
  }
  candidates.sort((a, b) => b.nameScore - a.nameScore
    || compareText(a.expected.key, b.expected.key) || compareText(a.actual.key, b.actual.key));
  const used = new Set();
  return candidates.filter(({ expected, actual }) => {
    if (used.has(expected) || used.has(actual)) return false;
    used.add(expected).add(actual);
    return true;
  });
}

/**
 * Hungarian algorithm: the one-to-one assignment of rows to columns with the highest total.
 * Needs no more rows than columns. Returns the column of each row.
 * @param {number[][]} points
 */
function assign(points) {
  const rows = points.length;
  if (rows === 0) return [];
  const columns = points[0].length;
  const rowPotential = new Array(rows + 1).fill(0);
  const columnPotential = new Array(columns + 1).fill(0);
  const rowOf = new Array(columns + 1).fill(0);
  const previous = new Array(columns + 1).fill(0);
  for (let row = 1; row <= rows; row += 1) {
    rowOf[0] = row;
    let column = 0;
    const slack = new Array(columns + 1).fill(Infinity);
    const visited = new Array(columns + 1).fill(false);
    do {
      visited[column] = true;
      const current = rowOf[column];
      let delta = Infinity;
      let next = 0;
      for (let candidate = 1; candidate <= columns; candidate += 1) {
        if (visited[candidate]) continue;
        const cost = -points[current - 1][candidate - 1] - rowPotential[current] - columnPotential[candidate];
        if (cost < slack[candidate]) {
          slack[candidate] = cost;
          previous[candidate] = column;
        }
        if (slack[candidate] < delta) {
          delta = slack[candidate];
          next = candidate;
        }
      }
      for (let candidate = 0; candidate <= columns; candidate += 1) {
        if (visited[candidate]) {
          rowPotential[rowOf[candidate]] += delta;
          columnPotential[candidate] -= delta;
        } else slack[candidate] -= delta;
      }
      column = next;
    } while (rowOf[column] !== 0);
    while (column !== 0) {
      rowOf[column] = rowOf[previous[column]];
      column = previous[column];
    }
  }
  const result = new Array(rows).fill(-1);
  for (let column = 1; column <= columns; column += 1) {
    if (rowOf[column] > 0) result[rowOf[column] - 1] = column - 1;
  }
  return result;
}

function comparePair(expected, actual) {
  const priceOk = expected.cents !== null && expected.cents === actual.cents;
  const quantityOk = sameQuantity(expected.quantity, actual.quantity);
  const nameScore = likeness(expected.name, actual.name);
  const points = priceOk || nameScore >= MIN_NAME_SCORE
    ? (priceOk ? PRICE_POINTS : 0) + (quantityOk ? QUANTITY_POINTS : 0) + Math.round(NAME_POINTS * nameScore)
    : 0;
  return { priceOk, quantityOk, nameScore, points };
}

/** Best pairing of the lines that are left after merged groups are settled. */
function alignLines(expectedLines, actualLines) {
  const flip = expectedLines.length > actualLines.length;
  const [rows, columns] = flip ? [actualLines, expectedLines] : [expectedLines, actualLines];
  const pairs = rows.map((row) => columns.map((column) => (flip ? comparePair(column, row) : comparePair(row, column))));
  const columnOf = assign(pairs.map((row) => row.map((pair) => pair.points)));
  return rows.flatMap((row, index) => {
    const pair = pairs[index][columnOf[index]];
    if (!pair || pair.points === 0) return [];
    const column = columns[columnOf[index]];
    return [{ expected: flip ? column : row, actual: flip ? row : column, ...pair }];
  });
}

/**
 * @param {LineItem[]} actualItems
 * @param {LineItem[]} expectedItems
 * @returns {ItemsScore}
 */
export function scoreItems(actualItems, expectedItems) {
  const expectedLines = toLines(expectedItems);
  const actualLines = toLines(actualItems);
  const settled = new Set();
  const matched = [];
  let points = 0;

  for (const { expected, actual, nameScore } of pairMergedGroups(expectedLines, actualLines)) {
    const pooled = { item: actual.lines[0].item.item, price: actual.cents / 100, quantity: actual.quantity };
    for (const line of expected.lines) {
      matched.push({ index: line.index, expected: line.item, actual: pooled, priceOk: true, quantityOk: true, nameScore, merged: true });
      points += PRICE_POINTS + QUANTITY_POINTS + Math.round(NAME_POINTS * nameScore);
      settled.add(line);
    }
    for (const line of actual.lines) settled.add(line);
  }

  const open = (lines) => lines.filter((line) => !settled.has(line));
  for (const pair of alignLines(open(expectedLines), open(actualLines))) {
    const { expected, actual, priceOk, quantityOk, nameScore } = pair;
    matched.push({ index: expected.index, expected: expected.item, actual: actual.item, priceOk, quantityOk, nameScore });
    points += pair.points;
    settled.add(expected).add(actual);
  }

  const leftover = (lines) => open(lines).sort((a, b) => a.index - b.index).map((line) => line.item);
  const missing = leftover(expectedLines);
  const extra = leftover(actualLines);
  const slots = expectedLines.length + extra.length;
  return {
    score: slots === 0 ? 1 : points / (POINTS * slots),
    matched: matched.sort((a, b) => a.index - b.index).map(({ index, ...match }) => match),
    missing,
    extra,
  };
}

const field = (expected, actual, applies, correct) => ({
  score: applies ? Number(correct) : null, expected: expected ?? null, actual: actual ?? null, applies,
});

const moneyField = (expected, actual) => field(
  expected, actual, isNumber(expected), toCents(expected) === toCents(actual),
);

/** Tax and tip: no amount and an amount of 0 mean the same on a bill. */
const sameOrNone = (expected, actual) => (toCents(expected) ?? 0) === (toCents(actual) ?? 0);

const hasText = (value) => normaliseText(value) !== '';
const sameText = (a, b) => normaliseText(a) === normaliseText(b);

/** Compares postcodes without spacing, and US ones without the +4 that receipts often leave out. */
function zipKey(value) {
  const text = String(value ?? '').trim();
  const us = text.match(/^(\d{5})(?:[-\s]?\d{4})?$/);
  return us ? us[1] : normaliseText(text).replaceAll(' ', '');
}

function placeField(expected, actual) {
  if (hasText(expected.zip)) {
    return field(expected.zip, actual.zip, true, zipKey(expected.zip) === zipKey(actual.zip));
  }
  const keys = ['city', 'state'].filter((key) => hasText(expected[key]));
  const join = (source) => keys.map((key) => source[key]).filter(hasText).join(', ') || null;
  return field(join(expected), join(actual), keys.length > 0, keys.every((key) => sameText(expected[key], actual[key])));
}

const asObject = (value) => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {});

function buildFields(actual, expected, items) {
  const want = asObject(expected.summary);
  const got = asObject(actual.summary);
  const inventedTip = !isNumber(want.gratuity) && (toCents(got.gratuity) ?? 0) !== 0;
  return {
    items: {
      score: items.score,
      expected: toLines(expected.items).length,
      actual: toLines(actual.items).length,
      applies: Array.isArray(expected.items),
    },
    total: moneyField(want.total, got.total),
    tax: field(want.tax, got.tax, isNumber(want.tax), sameOrNone(want.tax, got.tax)),
    subtotal: moneyField(want.subtotal, got.subtotal),
    gratuity: field(want.gratuity, got.gratuity, isNumber(want.gratuity) || inventedTip, sameOrNone(want.gratuity, got.gratuity)),
    merchant: field(expected.merchant, actual.merchant, hasText(expected.merchant),
      similarity(expected.merchant, actual.merchant) >= SAME_NAME_SCORE),
    date: field(expected.date, actual.date, hasText(expected.date),
      hasText(actual.date) && normaliseDate(expected.date) === normaliseDate(actual.date)),
    place: placeField(expected, actual),
  };
}

function weightedMean(fields) {
  let sum = 0;
  let weight = 0;
  for (const [name, share] of Object.entries(WEIGHTS)) {
    if (!fields[name].applies) continue;
    sum += share * fields[name].score;
    weight += share;
  }
  return weight === 0 ? 0 : sum / weight;
}

/**
 * True when a price sits on the wrong name: the model's name for this line fits another line of the
 * receipt, at another unit price. The sums still work out, but the wrong person would pay.
 */
function hasSwappedPrices(items, expectedItems) {
  const lines = toLines(expectedItems);
  const unit = (line) => line.cents / line.quantity;
  return items.matched.some((match) => {
    if (match.nameScore >= SAME_NAME_SCORE) return false;
    const [own] = toLines([match.expected]);
    const [read] = toLines([match.actual]);
    return lines.some((line) => line.name !== own.name && unit(line) !== unit(own)
      && likeness(line.name, read.name) >= SAME_NAME_SCORE);
  });
}

/**
 * True when splitting this bill from the extraction gives everybody the right amount. A tax or tip
 * that is not on the receipt counts against it, because it would be charged to somebody.
 */
function isBillExact(actual, expected, items) {
  const want = asObject(expected.summary);
  const got = asObject(actual.summary);
  return items.missing.length === 0 && items.extra.length === 0
    && items.matched.every((match) => match.priceOk && match.quantityOk)
    && !hasSwappedPrices(items, expected.items)
    && (!isNumber(want.total) || toCents(want.total) === toCents(got.total))
    && sameOrNone(want.tax, got.tax) && sameOrNone(want.gratuity, got.gratuity);
}

/**
 * @param {Extraction|null} actual
 * @param {Extraction} expected
 * @returns {Score}
 */
export function scoreExtraction(actual, expected) {
  const want = asObject(expected);
  if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return zeroScore(want);
  const items = scoreItems(actual.items, want.items);
  const fields = buildFields(actual, want, items);
  return { accuracy: weightedMean(fields), billExact: isBillExact(actual, want, items), fields, items };
}

/**
 * The score of a trial that gave no usable answer.
 * @param {Extraction} expected
 * @returns {Score}
 */
export function zeroScore(expected) {
  const want = asObject(expected);
  const missing = toLines(want.items).sort((a, b) => a.index - b.index).map((line) => line.item);
  const items = { score: 0, matched: [], missing, extra: [] };
  const fields = Object.fromEntries(Object.entries(buildFields({}, want, items)).map(
    ([name, value]) => [name, value.applies ? { ...value, score: 0 } : value],
  ));
  return { accuracy: 0, billExact: false, fields, items };
}
