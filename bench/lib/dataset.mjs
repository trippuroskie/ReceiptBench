import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { UsageError } from './args.mjs';

/**
 * @typedef {{id:string, description:string, tags:string[], sumNote:string|null, dir:string, imagePath:string, mimeType:string, expected:object}} Task
 * @typedef {{name:string, version:string, description:string, path:string, digest:string, tasks:Task[]}} Dataset
 */

const MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
const FIELDS = ['merchant', 'location', 'zip', 'city', 'state', 'date', 'items', 'summary'];
const ITEM_FIELDS = ['item', 'price', 'quantity', 'unit_price'];
const SUMMARY_FIELDS = ['subtotal', 'tax', 'total', 'gratuity'];

/** `*`, `?` and `[a-z]`, against a whole task id. */
export function globToRegExp(glob) {
  const body = glob.replace(/\[[\w-]+\]|\*+|[^\w-]/g, (part) => {
    if (part.startsWith('*')) return '.*';
    if (part === '?') return '.';
    return part.length > 1 ? part : `\\${part}`;
  });
  try {
    return new RegExp(`^${body}$`, 'i');
  } catch {
    throw new UsageError(`"${glob}" is not a usable pattern`);
  }
}

export const matchesAny = (id, globs) => globs.some((glob) => globToRegExp(glob).test(id));

/** A name under datasets/, or a path to a dataset folder. */
export function resolveDatasetPath(nameOrPath, { root, cwd = process.cwd() }) {
  const candidates = [path.join(root, 'datasets', nameOrPath), path.resolve(cwd, nameOrPath)];
  const found = candidates.find((dir) => existsSync(path.join(dir, 'dataset.json')));
  if (!found) throw new UsageError(`No dataset "${nameOrPath}"`, `Looked for dataset.json in ${candidates.join(' and ')}`);
  return found;
}

async function readJson(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    throw new Error(`${path.basename(file)} ${error.code === 'ENOENT' ? 'is missing' : `can't be read (${error.code})`}`);
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path.basename(file)} is not valid JSON: ${error.message}`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${path.basename(file)} must hold a JSON object`);
  return value;
}

/** Task folders, sorted by id. Folders that start with "." or "_" are not tasks. */
export async function listTaskIds(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.filter((e) => e.isDirectory() && !/^[._]/.test(e.name)).map((e) => e.name).sort();
}

/** @returns {Promise<Task>} */
export async function loadTask(datasetDir, id) {
  const dir = path.join(datasetDir, id);
  const meta = await readJson(path.join(dir, 'task.json'));
  const expected = await readJson(path.join(dir, 'expected.json'));
  if (meta.id !== id) throw new Error(`task.json has id "${meta.id}", but the folder is "${id}"`);
  const image = meta.image ?? 'receipt.jpg';
  const mimeType = MIME[path.extname(String(image)).toLowerCase()];
  // Images are sent to a third party, so a dataset must not be able to point at a file outside its own folder.
  if (typeof image !== 'string' || image !== path.basename(image) || !mimeType) {
    throw new Error(`"image" must be the name of a jpg, png or webp file in the task's folder, got ${JSON.stringify(image)}`);
  }
  const imagePath = path.join(dir, image);
  if (!existsSync(imagePath)) throw new Error(`${image} is missing`);
  if (path.dirname(await realpath(imagePath)) !== await realpath(dir)) throw new Error(`${image} links to a file outside the task's folder`);
  if (!Array.isArray(expected.items)) throw new Error('expected.json has no "items" array');
  return {
    id, dir, imagePath, mimeType, expected,
    description: meta.description ?? '',
    tags: Array.isArray(meta.tags) ? meta.tags : [],
    sumNote: typeof meta.sumNote === 'string' && meta.sumNote ? meta.sumNote : null,
  };
}

/** Lengths go into the hash too, so content can't shift between files without changing it. */
async function digestTasks(tasks) {
  const hash = createHash('sha256');
  for (const task of [...tasks].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    hash.update(`task ${task.id}\n`);
    for (const file of [path.join(task.dir, 'task.json'), path.join(task.dir, 'expected.json'), task.imagePath]) {
      const content = await readFile(file);
      hash.update(`${path.basename(file)} ${content.length}\n`).update(content);
    }
  }
  return hash.digest('hex');
}

/**
 * @param {string} dir
 * @param {{include?:string[], exclude?:string[], limit?:number|null, taskIds?:string[]|null}} [filter] taskIds is exact, for a resumed job
 * @returns {Promise<Dataset>}
 */
export async function loadDataset(dir, { include = [], exclude = [], limit = null, taskIds = null } = {}) {
  const meta = await readJson(path.join(dir, 'dataset.json'));
  const all = await listTaskIds(dir);
  let ids = taskIds ?? all.filter((id) => (!include.length || matchesAny(id, include)) && !matchesAny(id, exclude));
  if (limit) ids = ids.slice(0, limit);
  const gone = ids.filter((id) => !all.includes(id));
  if (gone.length) throw new Error(`The dataset no longer has ${gone.join(', ')}`);
  if (!ids.length) throw new UsageError(all.length ? 'No receipt matches the filters' : `${dir} has no tasks`, all.length ? `Ids look like: ${all.slice(0, 5).join(', ')}` : undefined);
  const tasks = [];
  for (const id of ids) {
    try {
      tasks.push(await loadTask(dir, id));
    } catch (error) {
      throw new Error(`Task ${id}: ${error.message}. Run "check" to see every problem.`);
    }
  }
  return {
    name: meta.name ?? path.basename(dir), version: String(meta.version ?? ''), description: meta.description ?? '',
    path: dir, digest: await digestTasks(tasks), tasks,
  };
}

// toPrecision first: 1.005 * 100 is 100.49999999999999.
const cents = (value) => Math.round(Number((value * 100).toPrecision(12)));
const isMoney = (value) => typeof value === 'number' && Number.isFinite(value) && Math.abs(value * 100 - Math.round(value * 100)) < 1e-6;
const isDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
const strangers = (object, known) => Object.keys(object).filter((key) => !known.includes(key));

/** Every arithmetic and shape problem in one expected.json. */
export function findExpectedProblems(expected, { sumNote = null } = {}) {
  const problems = strangers(expected, FIELDS).map((key) => `unknown field "${key}"`);
  for (const key of ['merchant', 'location', 'zip', 'city', 'state', 'date']) {
    if (expected[key] !== undefined && (typeof expected[key] !== 'string' || !expected[key].trim())) {
      problems.push(`"${key}" must be text; leave it out when it is not printed`);
    }
  }
  if (typeof expected.date === 'string' && !isDate(expected.date)) problems.push(`date "${expected.date}" is not a real YYYY-MM-DD date`);
  if (!expected.items.length) problems.push('"items" is empty');
  expected.items.forEach((item, i) => {
    const where = `item ${i + 1} (${item?.item ?? 'no name'})`;
    if (item === null || typeof item !== 'object') return void problems.push(`item ${i + 1} is not an object`);
    problems.push(...strangers(item, ITEM_FIELDS).map((key) => `${where}: unknown field "${key}"`));
    if (typeof item.item !== 'string' || !item.item.trim()) problems.push(`${where}: needs a name in "item"`);
    if (!isMoney(item.price)) problems.push(`${where}: price ${JSON.stringify(item.price)} is not an amount in whole cents`);
    if (!(typeof item.quantity === 'number' && item.quantity > 0)) problems.push(`${where}: quantity ${JSON.stringify(item.quantity)} is not a positive number`);
    else if (item.unit_price !== undefined && cents(item.quantity * item.unit_price) !== cents(item.price)) {
      problems.push(`${where}: ${item.quantity} x ${item.unit_price} is not ${item.price}`);
    }
  });
  const summary = expected.summary ?? {};
  problems.push(...strangers(summary, SUMMARY_FIELDS).map((key) => `summary: unknown field "${key}"`));
  for (const key of SUMMARY_FIELDS) {
    if (summary[key] !== undefined && !isMoney(summary[key])) problems.push(`summary: ${key} ${JSON.stringify(summary[key])} is not an amount in whole cents`);
  }
  if (summary.total === undefined) problems.push('summary: "total" is missing');
  if (isMoney(summary.subtotal) && !sumNote) {
    const sum = expected.items.reduce((total, item) => total + cents(item?.price ?? 0), 0);
    if (sum !== cents(summary.subtotal)) {
      problems.push(`items add up to ${(sum / 100).toFixed(2)}, but subtotal is ${summary.subtotal.toFixed(2)}; fix one, or explain it in "sumNote" in task.json`);
    }
  }
  return problems;
}

function imageProblem(bytes, mimeType) {
  const kind = bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ? 'image/jpeg'
    : bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) ? 'image/png'
      : bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP' ? 'image/webp' : null;
  if (!kind) return 'the image is not a jpg, png or webp file';
  return kind === mimeType ? null : `the image is ${kind}, but its name says ${mimeType}`;
}

/**
 * @param {string} dir
 * @param {{parseExtraction:Function, scoreExtraction:Function}} scoring
 * @returns {Promise<{tasks:number, problems:{task:string|null, message:string}[]}>}
 */
export async function checkDataset(dir, { parseExtraction, scoreExtraction }) {
  const problems = [];
  const add = (task, message) => problems.push({ task, message });
  try {
    const meta = await readJson(path.join(dir, 'dataset.json'));
    for (const key of ['name', 'version', 'description', 'license']) if (!meta[key]) add(null, `dataset.json has no "${key}"`);
  } catch (error) {
    add(null, error.message);
  }
  const ids = await listTaskIds(dir);
  if (!ids.length) add(null, 'there are no tasks');
  for (const id of ids) {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)) add(id, 'the folder name is not kebab-case');
    let task;
    try {
      task = await loadTask(dir, id);
    } catch (error) {
      add(id, error.message);
      continue;
    }
    const wrongImage = (await stat(task.imagePath)).size ? imageProblem(await readFile(task.imagePath), task.mimeType) : 'the image is empty';
    if (wrongImage) add(id, wrongImage);
    const found = findExpectedProblems(task.expected, task);
    found.forEach((message) => add(id, message));
    if (found.length) continue;
    const parsed = parseExtraction(JSON.stringify(task.expected));
    const score = parsed.ok ? scoreExtraction(parsed.extraction, task.expected) : null;
    if (!score || score.accuracy < 1 - 1e-9 || !score.billExact) {
      add(id, `its own expected answer scores ${score ? `${(score.accuracy * 100).toFixed(1)}%` : `nothing (${parsed.error})`} instead of 100%`);
    }
  }
  return { tasks: ids.length, problems };
}
