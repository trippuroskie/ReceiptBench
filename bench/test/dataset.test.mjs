import assert from 'node:assert/strict';
import { symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { checkDataset, findExpectedProblems, loadDataset, matchesAny } from '../lib/dataset.mjs';
import { loadScoring } from '../lib/runner.mjs';
import { EXPECTED, tempDir, writeDataset } from './fixtures.mjs';

test('tasks load in id order and can be filtered', async (t) => {
  const dir = await writeDataset(await tempDir(t), { 'bar-tab': {}, 'cafe-one': {}, 'cafe-two': {}, _draft: {} });
  const ids = async (filter) => (await loadDataset(dir, filter)).tasks.map((task) => task.id);
  assert.deepEqual(await ids(), ['bar-tab', 'cafe-one', 'cafe-two']);
  assert.deepEqual(await ids({ include: ['cafe-*'], exclude: ['*-two'] }), ['cafe-one']);
  assert.deepEqual(await ids({ limit: 2 }), ['bar-tab', 'cafe-one']);
  await assert.rejects(loadDataset(dir, { include: ['nope'] }), /No receipt matches/);
  await assert.rejects(loadDataset(dir, { taskIds: ['gone'] }), /no longer has gone/);
});

test('patterns match whole ids', () => {
  assert.ok(matchesAny('01-cafe', ['0[1-3]-*']));
  assert.ok(matchesAny('a.b', ['a.b']));
  assert.ok(!matchesAny('axb', ['a.b']));
  assert.ok(!matchesAny('cafe-one', ['cafe']));
});

test('the digest follows the selected files only', async (t) => {
  const dir = await writeDataset(await tempDir(t), { 'task-a': {}, 'task-b': {} });
  const digest = async (filter) => (await loadDataset(dir, filter)).digest;
  const [all, onlyA] = [await digest(), await digest({ include: ['task-a'] })];
  assert.match(all, /^[0-9a-f]{64}$/);
  assert.notEqual(all, onlyA);
  await writeFile(path.join(dir, 'task-b', 'receipt.jpg'), 'changed');
  assert.notEqual(await digest(), all);
  assert.equal(await digest({ include: ['task-a'] }), onlyA);
});

test('an image can never come from outside its task folder', async (t) => {
  const base = await tempDir(t);
  await writeFile(path.join(base, 'secret.jpg'), 'secret');
  const dir = await writeDataset(path.join(base, 'data'), { climb: { meta: { image: '../../secret.jpg' } }, linked: { image: null }, env: { meta: { image: '.env.local' } } });
  await symlink(path.join(base, 'secret.jpg'), path.join(dir, 'linked', 'receipt.jpg'));
  await assert.rejects(loadDataset(dir, { include: ['climb'] }), /must be the name of/);
  await assert.rejects(loadDataset(dir, { include: ['env'] }), /must be the name of/);
  await assert.rejects(loadDataset(dir, { include: ['linked'] }), /outside the task's folder/);
});

test('expected answers are checked for shape and arithmetic', () => {
  assert.deepEqual(findExpectedProblems(EXPECTED), []);
  const broken = structuredClone(EXPECTED);
  broken.date = '2026-02-30';
  broken.shop = 'x';
  broken.items[0].price = 7.5;
  broken.items[1].quantity = 0;
  const text = findExpectedProblems(broken).join('\n');
  for (const part of [/unknown field "shop"/, /2026-02-30/, /2 x 3.5 is not 7.5/, /quantity 0/, /add up to 12.75, but subtotal is 12.25/]) assert.match(text, part);
  const discounted = { ...EXPECTED, summary: { ...EXPECTED.summary, subtotal: 11 } };
  assert.equal(findExpectedProblems(discounted).length, 1);
  assert.deepEqual(findExpectedProblems(discounted, { sumNote: 'A discount is printed apart' }), []);
});

test('check reports every broken task and passes a good set', async (t) => {
  const scoring = await loadScoring();
  const base = await tempDir(t);
  const good = await writeDataset(path.join(base, 'good'), { 'task-a': {} });
  assert.deepEqual(await checkDataset(good, scoring), { tasks: 1, problems: [] });
  const bad = await writeDataset(path.join(base, 'bad'), {
    'no-image': { image: null }, 'not-json': { expected: '{' }, 'other-id': { meta: { id: 'x' } }, 'text-image': { image: Buffer.from('hello world!') }, Upper_Case: {},
  });
  const { problems } = await checkDataset(bad, scoring);
  const of = (id) => problems.filter((p) => p.task === id).map((p) => p.message).join();
  assert.match(of('no-image'), /receipt.jpg is missing/);
  assert.match(of('not-json'), /not valid JSON/);
  assert.match(of('other-id'), /id "x"/);
  assert.match(of('text-image'), /not a jpg, png or webp/);
  assert.match(of('Upper_Case'), /kebab-case/);
});
