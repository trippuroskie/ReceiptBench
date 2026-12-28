/**
 * Turns the raw text a model returned into an Extraction, or says why it cannot.
 * Nothing in here throws on bad model output: a broken reply is a result, not a crash.
 *
 * @typedef {{item?: string, price?: number, quantity: number, unit_price?: number}} LineItem
 * @typedef {{subtotal?: number, tax?: number, total?: number, gratuity?: number}} Summary
 * @typedef {{merchant?: string, location?: string, zip?: string, city?: string, state?: string,
 *   date?: string, items: LineItem[], summary?: Summary}} Extraction
 * @typedef {{ok: boolean, extraction: Extraction|null, error: string|null}} ParseResult
 */

const EMPTY_WORDS = new Set(['', 'null', 'n/a', 'na', 'none', 'unknown', 'undefined']);
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// Digits with thousands groups split by a space or apostrophe, else any run of digits, dots and commas.
// A leading dot counts only when no letter precedes it, so "Rs.500" is 500 and ".50" is 0.5.
const NUMBER_TOKEN = /\d{1,3}(?:[ \u00a0\u202f'’]\d{3})+(?!\d)(?:[.,]\d+)?|\d+(?:[.,]\d+)*|(?<![\p{L}\d])[.,]\d+/gu;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (object, key) => (isObject(object) && Object.hasOwn(object, key) ? object[key] : undefined);

/** Unwraps {value, confidence}, which some prompts ask for. */
function unwrap(value) {
  let current = value;
  for (let depth = 0; depth < 3 && isObject(current) && Object.hasOwn(current, 'value'); depth += 1) {
    current = current.value;
  }
  return current;
}

/** First non-empty value among the aliases. */
function pick(object, ...keys) {
  for (const key of keys) {
    const value = unwrap(own(object, key));
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

/**
 * Resolves which of "." and "," is the decimal mark.
 * @param {string} token digits, dots and commas
 */
function tokenToNumber(token) {
  const digits = token.replace(/[ \u00a0\u202f'’]/g, '');
  const lastDot = digits.lastIndexOf('.');
  const lastComma = digits.lastIndexOf(',');
  if (lastDot === -1 && lastComma === -1) return Number(digits);
  if (lastDot !== -1 && lastComma !== -1) {
    const decimal = lastDot > lastComma ? '.' : ',';
    const group = decimal === '.' ? ',' : '.';
    return Number(digits.replaceAll(group, '').replace(decimal, '.'));
  }
  const mark = lastDot === -1 ? ',' : '.';
  const parts = digits.split(mark);
  if (parts.length > 2) {
    return parts.slice(1).every((part) => part.length === 3) ? Number(parts.join('')) : NaN;
  }
  // "1,234" is a thousands group; "1.234" and "0,500" are read as decimals.
  if (mark === ',' && parts[1].length === 3 && /^[1-9]/.test(parts[0])) return Number(parts.join(''));
  return Number(parts.join('.'));
}

/**
 * Reads an amount from a number or a string such as "$1,234.50", "12,50 €" or "(5.00)".
 * Returns undefined when there is no single clear number in it.
 * @param {unknown} value
 * @returns {number|undefined}
 */
export function parseNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string' || value.length > 64) return undefined;
  const text = value.trim();
  if (text.includes('%')) return undefined;
  const tokens = [...text.matchAll(NUMBER_TOKEN)];
  if (tokens.length !== 1) return undefined;
  const amount = tokenToNumber(tokens[0][0]);
  if (!Number.isFinite(amount)) return undefined;
  const before = text.slice(0, tokens[0].index);
  const after = text.slice(tokens[0].index + tokens[0][0].length);
  const negative = /[-−–]\s*[^\d\s]{0,3}\s*$/.test(before)
    || /^\s*[-−–]\s*$/.test(after)
    || (/^\s*\(/.test(before) && /\)\s*$/.test(after));
  return negative && amount !== 0 ? -amount : amount;
}

function isoDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  const real = date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  if (!real) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

const fullYear = (text) => (text.length === 2 ? 2000 + Number(text) : Number(text));
const monthNumber = (name) => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;

/**
 * Coerces a date to YYYY-MM-DD. Slashes and dashes are read as US month first unless that is
 * impossible. A dotted date is day first in most countries that use dots, so "05.06.2024" is
 * ambiguous and comes back unchanged, as does anything else that is not a clear date.
 * @param {string} text
 * @returns {string}
 */
export function normaliseDate(text) {
  const raw = String(text).trim();
  let match = raw.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/);
  if (match) return isoDate(Number(match[1]), Number(match[2]), Number(match[3])) ?? raw;

  match = raw.match(/^(\d{1,2})([-/.])(\d{1,2})\2(\d{4}|\d{2})(?!\d)/);
  if (match) {
    const [first, second, year] = [Number(match[1]), Number(match[3]), fullYear(match[4])];
    const monthFirst = isoDate(year, first, second);
    const dayFirst = isoDate(year, second, first);
    if (match[2] === '.' && monthFirst && dayFirst && monthFirst !== dayFirst) return raw;
    return monthFirst ?? dayFirst ?? raw;
  }

  const month = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?';
  match = raw.match(new RegExp(`\\b${month}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, 'i'));
  if (match) return isoDate(Number(match[3]), monthNumber(match[1]), Number(match[2])) ?? raw;
  match = raw.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?[\\s-]+${month},?[\\s-]+(\\d{4})\\b`, 'i'));
  if (match) return isoDate(Number(match[3]), monthNumber(match[2]), Number(match[1])) ?? raw;
  return raw;
}

function toText(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const text = String(value).trim();
  return EMPTY_WORDS.has(text.toLowerCase()) ? undefined : text;
}

/** A US zip sent as a JSON number loses its leading zeros. */
function toZip(value) {
  const text = toText(value);
  return typeof value === 'number' && text !== undefined ? text.padStart(5, '0') : text;
}

/** Drops undefined entries so that an absent field is absent, not null. */
const compact = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

/** @returns {LineItem|null} */
function toLineItem(entry) {
  const raw = unwrap(entry);
  if (typeof raw === 'string') return toText(raw) ? { item: toText(raw), quantity: 1 } : null;
  if (!isObject(raw)) return null;
  const item = toText(pick(raw, 'item', 'name'));
  const price = parseNumber(pick(raw, 'price'));
  const unitPrice = parseNumber(pick(raw, 'unit_price'));
  if (item === undefined && price === undefined && unitPrice === undefined) return null;
  return compact({ item, price, quantity: parseNumber(pick(raw, 'quantity', 'qty')) ?? 1, unit_price: unitPrice });
}

/** @returns {Extraction} */
function toExtraction(raw, items) {
  const summary = pick(raw, 'summary');
  const money = compact({
    subtotal: parseNumber(pick(summary, 'subtotal')),
    tax: parseNumber(pick(summary, 'tax')),
    total: parseNumber(pick(summary, 'total')),
    gratuity: parseNumber(pick(summary, 'gratuity', 'tip')),
  });
  const date = toText(pick(raw, 'date'));
  return compact({
    merchant: toText(pick(raw, 'merchant')),
    location: toText(pick(raw, 'location')),
    zip: toZip(pick(raw, 'zip')),
    city: toText(pick(raw, 'city')),
    state: toText(pick(raw, 'state')),
    date: date === undefined ? undefined : normaliseDate(date),
    items: items.map(toLineItem).filter((item) => item !== null),
    summary: Object.keys(money).length > 0 ? money : undefined,
  });
}

/** Index of the bracket that closes the one at `start`, or -1 when the text ends first. */
function closingIndex(text, start) {
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (char === '\\') index += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '{' || char === '[') depth += 1;
    else if (char === '}' || char === ']') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/**
 * Every top-level JSON value in the text. Each scan resumes after the value it read, so the work
 * stays linear, and a value that never closes ends the search: its inner arrays must not be
 * mistaken for a whole reply, because a cut-off list of items is not an answer.
 */
function findJson(text) {
  const values = [];
  const opening = /\{(?=\s*["}])|\[(?=\s*[{[\]])/g;
  let error = null;
  for (let match = opening.exec(text); match; match = opening.exec(text)) {
    const end = closingIndex(text, match.index);
    if (end === -1) {
      error = 'JSON ends before it is complete';
      break;
    }
    try {
      values.push(JSON.parse(text.slice(match.index, end + 1)));
    } catch (cause) {
      error = `invalid JSON: ${String(cause.message).slice(0, 120)}`;
    }
    opening.lastIndex = end + 1;
  }
  return { values, error };
}

const itemsOf = (value) => {
  const items = pick(value, 'items');
  return Array.isArray(items) ? items : null;
};

/** A bare array is a list of items only if something in it looks like one. */
const isItemList = (value) => Array.isArray(value)
  && (value.length === 0 || value.some((entry) => pick(unwrap(entry), 'item', 'name', 'price') !== undefined));

/**
 * @param {unknown} text raw model output
 * @returns {ParseResult}
 */
export function parseExtraction(text) {
  const fail = (error) => ({ ok: false, extraction: null, error });
  if (typeof text !== 'string' || text.trim() === '') return fail('empty reply');
  try {
    const { values, error } = findJson(text);
    // Models that think aloud show a draft first, so the last complete object is the answer.
    const objects = values.flatMap((value) => (Array.isArray(value) ? value : [value])).filter(itemsOf);
    if (objects.length > 0) {
      const answer = objects.at(-1);
      return { ok: true, extraction: toExtraction(answer, itemsOf(answer)), error: null };
    }
    const list = values.filter(isItemList).at(-1);
    if (list && !error) return { ok: true, extraction: toExtraction({}, list), error: null };
    if (error) return fail(error);
    return fail(values.length > 0 ? 'JSON has no items array' : 'no JSON in the reply');
  } catch (cause) {
    return fail(`could not read the reply: ${String(cause?.message ?? cause).slice(0, 120)}`);
  }
}
