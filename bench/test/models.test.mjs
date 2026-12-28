import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { estimateCost, worstCaseUsd } from '../lib/estimate.mjs';
import { loadModelsConfig, modelSlugs, resolveModel, selectModels } from '../lib/models.mjs';
import { MODELS, tempDir } from './fixtures.mjs';

test('a spec takes the effort of the list unless it names one', () => {
  assert.deepEqual(resolveModel('acme/smart', MODELS), { id: 'acme/smart', name: 'Smart', effort: 'low', label: 'acme/smart@low', inputPrice: 2, outputPrice: 20 });
  assert.equal(resolveModel('acme/smart@high', MODELS).label, 'acme/smart@high');
  assert.equal(resolveModel('acme/fast', MODELS).label, 'acme/fast');
});

test('@default sends no effort even when the list has one', () => {
  const model = resolveModel('acme/smart@default', MODELS);
  assert.deepEqual([model.effort, model.label], [null, 'acme/smart']);
});

test('an unknown id is allowed and has no price', () => {
  assert.deepEqual(resolveModel('new/one:free@none', MODELS), { id: 'new/one:free', name: 'new/one:free', effort: 'none', label: 'new/one:free@none', inputPrice: null, outputPrice: null });
});

test('bad specs are refused', () => {
  assert.throws(() => resolveModel('acme/fast@extreme', MODELS), /Unknown effort "extreme"/);
  assert.throws(() => resolveModel('acme/fast@', MODELS), /no effort/);
  assert.throws(() => resolveModel('@low', MODELS), /not a model id/);
});

test('no specs means the whole list, and repeats count once', () => {
  assert.deepEqual(selectModels([], MODELS).map((m) => m.label), ['acme/fast', 'acme/smart@low']);
  assert.deepEqual(selectModels(['acme/smart', 'acme/smart@low', 'acme/smart@max'], MODELS).map((m) => m.label), ['acme/smart@low', 'acme/smart@max']);
  const twice = { models: [{ id: 'a/b', effort: 'low' }, { id: 'a/b', effort: 'high' }] };
  assert.deepEqual(selectModels([], twice).map((m) => m.label), ['a/b@low', 'a/b@high']);
});

test('folder names are safe and never shared by two models', () => {
  const slugs = modelSlugs([{ label: 'a/b' }, { label: 'a-b' }, { label: 'x/y:free@low' }, { label: '../..' }]);
  assert.equal(slugs.get('x/y:free@low'), 'x-y-free-low');
  assert.notEqual(slugs.get('a/b'), slugs.get('a-b'));
  for (const slug of slugs.values()) assert.match(slug, /^[a-z0-9][a-z0-9.-]*$/);
});

test('the model list is checked when it is read', async (t) => {
  const file = path.join(await tempDir(t), 'models.json');
  await writeFile(file, '{"models":[{"id":"a/b","effort":"huge"}]}');
  await assert.rejects(loadModelsConfig(file), /Unknown effort "huge"/);
  await writeFile(file, '{"models":[{"name":"no id"}]}');
  await assert.rejects(loadModelsConfig(file), /valid "id"/);
});

test('estimates add up, and an unknown price is named instead of guessed', () => {
  const [fast] = selectModels(['acme/fast'], MODELS);
  const setup = { tasks: 2, attempts: 3, prompt: 'x'.repeat(400), maxTokens: 1000 };
  // At most 5000 image + 100 prompt tokens at $1, 1000 reply tokens at $10, per million.
  assert.ok(Math.abs(worstCaseUsd(fast, setup) - 0.0151) < 1e-12);
  const known = estimateCost({ ...setup, models: [fast] });
  assert.ok(Math.abs(known.total.maxUsd - 0.0906) < 1e-12);
  assert.ok(known.total.likelyUsd < known.total.maxUsd);
  const mixed = estimateCost({ ...setup, models: [fast, resolveModel('new/one', MODELS)] });
  assert.deepEqual(mixed.unknown, ['new/one']);
  assert.equal(mixed.total.maxUsd, null);
  assert.equal(mixed.total.trials, 12);
});
