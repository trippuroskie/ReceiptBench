import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normaliseDate, parseExtraction, parseNumber } from '../lib/parse.mjs';

const read = (text) => {
  const result = parseExtraction(text);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.error, null);
  return result.extraction;
};

const rejects = (text, pattern) => {
  const result = parseExtraction(text);
  assert.equal(result.ok, false);
  assert.equal(result.extraction, null);
  assert.match(result.error, pattern);
};

test('reads a clean reply unchanged', () => {
  const bill = {
    merchant: 'Blue Fern Cafe', location: '12 Example St, Springfield, IL 62701', zip: '62701', city: 'Springfield', state: 'IL',
    date: '2024-05-12',
    items: [{ item: 'Coffee', price: 9, quantity: 2, unit_price: 4.5 }],
    summary: { subtotal: 9, tax: 0.72, total: 9.72, gratuity: 2 },
  };
  assert.deepEqual(read(JSON.stringify(bill)), bill);
});

test('finds JSON inside a code fence and prose', () => {
  const text = 'Sure {here you go}, the "bill":\n```json\n{"items":[{"item":"Tea {iced}","price":3}]}\n```\nAsk me [anything]!';
  assert.deepEqual(read(text).items, [{ item: 'Tea {iced}', price: 3, quantity: 1 }]);
});

test('takes the last complete object when a draft comes first', () => {
  assert.equal(read('{"items":[],"merchant":"Draft"}\nFinal:\n{"items":[],"merchant":"Final"}').merchant, 'Final');
});

test('accepts a bare items array, and an object inside an array', () => {
  assert.deepEqual(read('[{"name":"A","price":1},{"name":"B","price":2}]').items.map((line) => line.item), ['A', 'B']);
  assert.equal(read('[{"merchant":"M","items":[{"item":"A","price":1}]}]').merchant, 'M');
});

test('an empty items array is a valid reply', () => {
  assert.deepEqual(read('{"items":[]}'), { items: [] });
  assert.deepEqual(read('[]'), { items: [] });
});

test('unwraps {value, confidence} at every level', () => {
  const text = JSON.stringify({
    merchant: { value: 'Blue Fern', confidence: 0.9 },
    items: { value: [{ item: { value: 'Tea', confidence: 1 }, price: { value: '$3.00', confidence: 1 }, quantity: { value: 1 } }], confidence: 1 },
    summary: { value: { total: { value: 3, confidence: 0.5 }, tax: { value: null, confidence: 0 } }, confidence: 1 },
  });
  assert.deepEqual(read(text), { merchant: 'Blue Fern', items: [{ item: 'Tea', price: 3, quantity: 1 }], summary: { total: 3 } });
});

test('maps aliases and money strings, defaults quantity and drops nulls', () => {
  const text = JSON.stringify({
    merchant: null, zip: 2139, city: 'N/A', date: '',
    items: [{ name: 'Tea', price: '12,50 €', qty: '2x', unit_price: null }, null, {}, { item: 'Water', price: 0 }],
    summary: { total: '$1,234.50', tip: '5.00', tax: null, subtotal: 'n/a' },
  });
  assert.deepEqual(read(text), {
    zip: '02139',
    items: [{ item: 'Tea', price: 12.5, quantity: 2 }, { item: 'Water', price: 0, quantity: 1 }],
    summary: { total: 1234.5, gratuity: 5 },
  });
});

test('reads amounts in many formats', () => {
  const cases = {
    '$1,234.50': 1234.5, '1.234,50': 1234.5, '1 234,50 kr': 1234.5, "1'234.50": 1234.5, '1.234.567,89': 1234567.89,
    '1,234': 1234, '12,5': 12.5, '0,500': 0.5, '.50': 0.5, 'Rs.500': 500, 'USD 12.00': 12, '12.00 T': 12, '12,-': 12,
    '(5.00)': -5, '-$5.00': -5, '$-5.00': -5, '5.00-': -5, '−3,20 €': -3.2, '0.00': 0,
  };
  for (const [text, expected] of Object.entries(cases)) assert.equal(parseNumber(text), expected, text);
});

test('does not guess an amount from unclear text', () => {
  for (const text of ['', 'abc', '8%', '2 x 4.50', '1,2,3', '1.234.56', '9'.repeat(500), NaN, Infinity, true, {}, [5], null]) {
    assert.equal(parseNumber(text), undefined, String(text));
  }
});

test('coerces clear dates and leaves the rest alone', () => {
  const cases = {
    '2024-05-12': '2024-05-12', '2024-05-12T19:30:00Z': '2024-05-12', '2024/5/2': '2024-05-02',
    'May 12, 2024': '2024-05-12', 'Sun, Sept. 1st, 2024 7:30 PM': '2024-09-01', '12 May 2024': '2024-05-12', '12-May-2024': '2024-05-12',
    '05/12/2024': '2024-05-12', '05/12/24 18:02': '2024-05-12', '25/12/2024': '2024-12-25', '25.12.2024': '2024-12-25',
    '05.06.2024': '05.06.2024', '02/30/2024': '02/30/2024', '2024-13-45': '2024-13-45', yesterday: 'yesterday', '05/12': '05/12',
  };
  for (const [text, expected] of Object.entries(cases)) assert.equal(normaliseDate(text), expected, text);
});

test('rejects truncated JSON, even when a complete items array is inside', () => {
  rejects('{"merchant":"A","items":[{"item":"Tea","price":3},{"item":"Cof', /before it is complete/);
  rejects('```json\n{"items":[{"item":"Tea","price":3}],"summary":{"total":', /before it is complete/);
  rejects('[{"item":"Tea","price":3},', /before it is complete/);
});

test('rejects replies with no usable JSON', () => {
  rejects('I cannot read this image.', /no JSON/);
  rejects('', /empty/);
  rejects('{"merchant":"A"}', /no items array/);
  rejects('{"items":null}', /no items array/);
  rejects('{"items":"Tea 3.00"}', /no items array/);
  rejects('[1,2,3]', /no JSON/);
  rejects('{"items":[{"item":"Tea","price":3,}]}', /invalid JSON/);
});

test('never throws, whatever the model sends', () => {
  const nasty = [
    undefined, null, 42, {}, [], '{', '}', '[[[[', '{"'.repeat(5000), '['.repeat(200_000), '{"items":'.repeat(3000), '"', '\\', '\u0000',
    '{"items":[[],[[]],1,true,"Tea",{"item":{"a":1},"price":{"value":{"value":{"value":{"value":1}}}},"quantity":[]}],"summary":[1],"zip":{},"date":12}',
    '{"__proto__":{"items":[]},"constructor":1}', '{"items":[{"price":1e999}]}', '{"items":[{"item":"A","__proto__":null}],"summary":"x"}',
  ];
  for (const text of nasty) {
    const result = parseExtraction(text);
    assert.equal(typeof result.ok, 'boolean');
    assert.equal(result.ok, result.extraction !== null);
    assert.equal(result.ok, result.error === null);
  }
});
