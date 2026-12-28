import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseExtraction } from '../lib/parse.mjs';
import { WEIGHTS, scoreExtraction, scoreItems, similarity, toCents, zeroScore } from '../lib/score.mjs';

const line = (item, price, quantity = 1) => ({ item, price, quantity, unit_price: price / quantity });
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

const bill = {
  merchant: "Rosie's Diner", zip: '62701', city: 'Springfield', state: 'IL', date: '2024-05-12',
  items: [line('Coffee', 9, 2), line('Club Sandwich', 12.25), line('Iced Tea', 3.5), line('Lemonade', 3.5)],
  summary: { subtotal: 28.25, tax: 2.26, total: 35.51, gratuity: 5 },
};
const change = (edit) => {
  const copy = structuredClone(bill);
  edit(copy);
  return copy;
};

/** Every order of a short list. */
const orders = (list) => (list.length < 2 ? [list] : list.flatMap((item, index) => (
  orders([...list.slice(0, index), ...list.slice(index + 1)]).map((rest) => [item, ...rest])
)));

test('weights add up to 1', () => near(Object.values(WEIGHTS).reduce((sum, weight) => sum + weight, 0), 1));

test('the expected answer scores exactly 1', () => {
  const score = scoreExtraction(parseExtraction(JSON.stringify(bill)).extraction, bill);
  assert.equal(score.accuracy, 1);
  assert.equal(score.billExact, true);
  assert.deepEqual([score.items.missing, score.items.extra], [[], []]);
});

test('item order never changes the score', () => {
  const read = [line('Coffee', 9, 2), line('Clb Sandwch', 12.25), line('Ice Tea', 3.5), line('Lemonade', 5.3)];
  const scores = orders(read).flatMap((items) => orders(bill.items).slice(0, 6).map((expected) => {
    const { matched, score } = scoreItems(items, expected);
    return JSON.stringify([score, matched.map((match) => `${match.expected.item}>${match.actual.item}`).sort()]);
  }));
  assert.equal(new Set(scores).size, 1);
});

test('two items with the same price are told apart by name', () => {
  const { score, matched } = scoreItems([line('Lemonade', 3.5), line('Iced Tea', 3.5)], [line('Iced Tea', 3.5), line('Lemonade', 3.5)]);
  assert.equal(score, 1);
  assert.deepEqual(matched.map((match) => match.actual.item), ['Iced Tea', 'Lemonade']);
});

test('the same name twice with different prices pairs by price, and is not merged', () => {
  const expected = [line('Coffee', 3), line('Coffee', 4.5)];
  assert.equal(scoreItems([line('Coffee', 4.5), line('Coffee', 3)], expected).score, 1);
  const merged = scoreItems([line('Coffee', 7.5, 2)], expected);
  assert.equal(merged.missing.length, 1);
  assert.ok(merged.score < 0.5);
});

test('splitting or merging identical lines is not a mistake', () => {
  const single = [line('Beer', 7), line('Beer', 7)];
  const double = [line('Beer', 14, 2)];
  for (const [actual, expected] of [[single, double], [double, single]]) {
    const result = scoreItems(actual, expected);
    assert.equal(result.score, 1);
    assert.equal(result.matched.length, expected.length);
    assert.ok(result.matched.every((match) => match.merged && match.priceOk && match.quantityOk));
    assert.deepEqual([result.missing, result.extra], [[], []]);
    assert.equal(scoreExtraction({ items: actual }, { items: expected }).billExact, true);
  }
  assert.equal(scoreItems([line('Beer', 7), line('BEER', 14, 2)], [line('Beer', 14, 2), line('Beer', 7)]).score, 1);
  assert.equal(scoreItems([line('Beer', 21, 3)], [line('Beer', 14, 2), line('Beer', 7)]).score, 1);
});

test('merging is a mistake when the count, the price or the name is off', () => {
  const expected = [line('Beer', 7), line('Beer', 7)];
  for (const actual of [[line('Beer', 14, 1)], [line('Beer', 7, 1)], [line('Beer', 21, 3)], [line('Soup', 14, 2)]]) {
    const score = scoreExtraction({ items: actual }, { items: expected });
    assert.ok(score.items.score < 1);
    assert.equal(score.billExact, false);
  }
});

test('missing and extra items both cost points', () => {
  const missing = scoreExtraction(change((copy) => copy.items.pop()), bill);
  assert.equal(missing.items.score, 3 / 4);
  assert.deepEqual(missing.items.missing.map((item) => item.item), ['Lemonade']);
  assert.equal(missing.billExact, false);

  const extra = scoreExtraction(change((copy) => copy.items.push(line('Subway Ticket', 99))), bill);
  assert.equal(extra.items.score, 4 / 5);
  assert.deepEqual(extra.items.extra.map((item) => item.item), ['Subway Ticket']);
  assert.equal(extra.billExact, false);
  near(extra.accuracy, 1 - 0.45 / 5);
});

test('a unit price given as the line price is a wrong price', () => {
  const score = scoreExtraction(change((copy) => { copy.items[0].price = 4.5; }), bill);
  const [coffee] = score.items.matched;
  assert.deepEqual([coffee.priceOk, coffee.quantityOk, coffee.nameScore], [false, true, 1]);
  near(score.items.score, 3.5 / 4);
  assert.equal(score.billExact, false);
});

test('a right price aligns unlike names; a wrong price needs a similar one', () => {
  assert.equal(scoreItems([line('Xyz', 5)], [line('Burger', 5)]).matched.length, 1);
  const apart = scoreItems([line('Xyz', 6)], [line('Burger', 5)]);
  assert.deepEqual([apart.matched.length, apart.missing.length, apart.extra.length, apart.score], [0, 1, 1, 0]);
});

test('names do not decide whether the bill is exact', () => {
  const score = scoreExtraction(change((copy) => { copy.items[1].item = 'C1ub Sandwlch'; }), bill);
  assert.equal(score.billExact, true);
  assert.ok(score.accuracy < 1);
});

test('the alignment is the best one overall, not the first good one', () => {
  // Greedy would give "House Salad" the exact-name line and leave "House Salad Large" unmatched.
  const { matched, missing } = scoreItems(
    [line('House Salad', 11), line('Salad', 8)],
    [line('House Salad', 8), line('House Salad Large', 11)],
  );
  assert.equal(missing.length, 0);
  assert.ok(matched.every((match) => match.priceOk));
});

test('an invented tip is counted, a tip of 0 is not', () => {
  const noTip = change((copy) => { delete copy.summary.gratuity; });
  const invented = scoreExtraction(bill, noTip);
  assert.deepEqual(invented.fields.gratuity, { score: 0, expected: null, actual: 5, applies: true });
  near(invented.accuracy, 0.95);
  assert.equal(invented.billExact, false);

  const zero = scoreExtraction(change((copy) => { copy.summary.gratuity = 0; }), noTip);
  assert.equal(zero.fields.gratuity.applies, false);
  assert.equal(zero.accuracy, 1);
  assert.equal(zero.billExact, true);
});

test('tax 0 and no tax are the same, both ways', () => {
  const none = change((copy) => { delete copy.summary.tax; });
  const zero = change((copy) => { copy.summary.tax = 0; });
  for (const [actual, expected] of [[none, zero], [zero, none], [zero, zero], [none, none]]) {
    const score = scoreExtraction(actual, expected);
    assert.equal(score.accuracy, 1);
    assert.equal(score.billExact, true);
  }
  assert.equal(scoreExtraction(none, bill).fields.tax.score, 0);
  assert.equal(scoreExtraction(none, bill).billExact, false);
  assert.equal(scoreExtraction(bill, none).billExact, false);
});

test('fields that are not on the receipt do not count', () => {
  const small = { items: [line('Tea', 3)], summary: { total: 3 } };
  const score = scoreExtraction({ ...small, merchant: 'Guess', date: '2024-01-01', zip: '00000' }, small);
  assert.equal(score.accuracy, 1);
  assert.deepEqual(Object.keys(score.fields).filter((name) => score.fields[name].applies), ['items', 'total']);
  near(scoreExtraction({ ...small, summary: { total: 4 } }, small).accuracy, 0.45 / 0.65);
});

test('money ignores float noise but not a cent', () => {
  assert.equal(toCents(0.1 + 0.2), 30);
  assert.equal(toCents(1.005), 101);
  assert.equal(toCents(-0.29), -29);
  assert.ok(Object.is(toCents(-0), 0));
  assert.equal(toCents('3'), null);
  const total = (value) => scoreExtraction({ items: [], summary: { total: value } }, { items: [], summary: { total: 0.3 } }).fields.total.score;
  assert.deepEqual([total(0.1 + 0.2), total(0.31), total(undefined)], [1, 0, 0]);
});

test('merchant ignores case, accents and punctuation, and allows a small slip', () => {
  const merchant = (actual, expected) => scoreExtraction({ items: [], merchant: actual }, { items: [], merchant: expected }).fields.merchant.score;
  assert.equal(merchant('ROSIES  DINER', "Rosie's Diner"), 1);
  assert.equal(merchant('Cafe Azul & Co', 'CAFÉ AZUL AND CO.'), 1);
  assert.equal(merchant('Rosies Dinner', "Rosie's Diner"), 1);
  assert.equal(merchant('Golden Lantern', "Rosie's Diner"), 0);
  assert.equal(merchant(undefined, "Rosie's Diner"), 0);
  assert.equal(similarity('', ''), 0);
});

test('place uses the zip, or city and state when no zip is printed', () => {
  const place = (actual, expected) => scoreExtraction({ items: [], ...actual }, { items: [], ...expected }).fields.place;
  assert.equal(place({ zip: '62701-1234' }, { zip: '62701', city: 'Springfield' }).score, 1);
  assert.equal(place({ zip: '62702', city: 'Springfield' }, { zip: '62701', city: 'Springfield' }).score, 0);
  assert.equal(place({ zip: 'k1a0b1' }, { zip: 'K1A 0B1' }).score, 1);
  assert.equal(place({ city: 'SPRINGFIELD', state: 'il' }, { city: 'Springfield', state: 'IL' }).score, 1);
  assert.equal(place({ city: 'Springfield' }, { city: 'Springfield', state: 'IL' }).score, 0);
  assert.equal(place({ city: 'Springfield' }, {}).applies, false);
});

test('a receipt with no items', () => {
  assert.equal(scoreItems([], []).score, 1);
  assert.equal(scoreItems([line('Tea', 3)], []).score, 0);
});

test('zeroScore has the same shape and nothing right', () => {
  const zero = zeroScore(bill);
  const full = scoreExtraction(bill, bill);
  assert.deepEqual(Object.keys(zero), Object.keys(full));
  assert.deepEqual(Object.keys(zero.fields), Object.keys(full.fields));
  assert.deepEqual([zero.accuracy, zero.billExact, zero.items.score], [0, false, 0]);
  assert.deepEqual(zero.items.missing, bill.items);
  assert.ok(Object.values(zero.fields).every((field) => !field.applies || field.score === 0));
  assert.equal(zeroScore({ items: [], summary: { tax: 0 } }).fields.tax.score, 0);
});

test('odd extractions score low and never throw', () => {
  const odd = [
    null, undefined, 'text', [], {}, { items: 'x' }, { items: [null, 1, {}, { item: 5, price: 'x', quantity: null }] },
    { items: [{ item: 'Tea', price: NaN, quantity: Infinity }], summary: null, merchant: {}, date: 5, zip: [] },
  ];
  for (const actual of odd) {
    const { accuracy, billExact } = scoreExtraction(actual, bill);
    assert.ok(accuracy >= 0 && accuracy < 0.2);
    assert.equal(billExact, false);
  }
  assert.equal(scoreExtraction({}, undefined).accuracy, 0);
});

test('a runaway reply with thousands of lines is still scored quickly', () => {
  const items = Array.from({ length: 3000 }, (_, index) => line(`Item ${index}`, index));
  const started = performance.now();
  assert.ok(scoreExtraction({ ...bill, items }, bill).items.score < 0.01);
  assert.ok(performance.now() - started < 5000);
});

test('the alignment matches a brute-force search on random bills', () => {
  let state = 7;
  const random = (limit) => {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    return Math.floor((state / 2 ** 31) * limit);
  };
  const names = ['Tea', 'Iced Tea', 'Ice Tea', 'Soup', 'Soup Bowl', 'Bowl'];
  const randomLines = () => Array.from({ length: 1 + random(4) }, () => line(names[random(6)], 2 + random(3), 1 + random(2)));
  const pairPoints = (a, b) => {
    const name = similarity(a.item, b.item);
    if (a.price !== b.price && name < 0.5) return 0;
    return (a.price === b.price ? 0.5 : 0) + (a.quantity === b.quantity ? 0.2 : 0) + 0.3 * name;
  };
  const best = (rows, columns) => {
    if (rows.length === 0) return 0;
    const [row, ...rest] = rows;
    return Math.max(best(rest, columns), ...columns.map((column, index) => (
      pairPoints(row, column) + best(rest, columns.filter((_, other) => other !== index))
    )));
  };
  for (let round = 0; round < 300; round += 1) {
    const [expected, actual] = [randomLines(), randomLines()];
    const result = scoreItems(actual, expected);
    if (result.matched.some((match) => match.merged)) continue;
    const points = result.score * (expected.length + result.extra.length);
    assert.ok(Math.abs(points - best(expected, actual)) < 1e-5, JSON.stringify({ expected, actual }));
  }
});

test('prices on the wrong names are not an exact bill, but a misread name alone still is', () => {
  const line = (item, price, quantity = 1) => ({ item, price, quantity, unit_price: price / quantity });
  const expected = { items: [line('Burger', 14), line('Salad', 9)], summary: { total: 23 } };
  const swapped = scoreExtraction({ items: [line('Burger', 9), line('Salad', 14)], summary: { total: 23 } }, expected);
  assert.equal(swapped.billExact, false);
  const misread = scoreExtraction({ items: [line('Bvrgcr', 14), line('S...d', 9)], summary: { total: 23 } }, expected);
  assert.equal(misread.billExact, true);
  const samePrice = { items: [line('Tea', 4), line('Coffee', 4)], summary: { total: 8 } };
  assert.equal(scoreExtraction({ items: [line('Coffee', 4), line('Tea', 4)], summary: { total: 8 } }, samePrice).billExact, true);
});
