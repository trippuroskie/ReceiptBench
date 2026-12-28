import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { UsageError } from './args.mjs';

export const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
/** `<id>@default` sends no effort at all, even when models.json sets one. */
const PROVIDER_DEFAULT = 'default';

/**
 * @typedef {{id:string, name:string, effort:string|null, label:string, inputPrice:number|null, outputPrice:number|null}} Model
 * @typedef {{models:{id:string, name?:string, inputPrice?:number|null, outputPrice?:number|null, effort?:string|null}[]}} ModelsConfig
 */

const price = (value) => (Number.isFinite(value) && value >= 0 ? value : null);

function checkEffort(effort, where) {
  if (effort && !EFFORTS.includes(effort)) {
    throw new UsageError(`Unknown effort "${effort}" in ${where}`, `Use one of ${EFFORTS.join(', ')}`);
  }
}

/** @returns {Promise<ModelsConfig>} */
export async function loadModelsConfig(file) {
  let config;
  try {
    config = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    throw new UsageError(`Can't read the model list ${file}: ${error.code ?? error.message}`);
  }
  if (!Array.isArray(config?.models)) throw new UsageError(`${file} needs a "models" array`);
  for (const model of config.models) {
    if (typeof model?.id !== 'string' || !model.id || model.id.includes('@')) {
      throw new UsageError(`${file} has a model without a valid "id"`);
    }
    checkEffort(model.effort, `${file} (${model.id})`);
  }
  return config;
}

/**
 * @param {string} spec `<id>` or `<id>@<effort>`
 * @param {ModelsConfig} config
 * @returns {Model}
 */
export function resolveModel(spec, config) {
  const at = spec.lastIndexOf('@');
  const id = (at === -1 ? spec : spec.slice(0, at)).trim();
  const wanted = at === -1 ? null : spec.slice(at + 1).trim();
  if (!id || /\s|@/.test(id)) throw new UsageError(`"${spec}" is not a model id`, 'Write it as provider/model or provider/model@effort');
  if (wanted === '') throw new UsageError(`"${spec}" has no effort after the @`, `Use one of ${EFFORTS.join(', ')}`);
  if (wanted !== PROVIDER_DEFAULT) checkEffort(wanted, `"${spec}"`);
  const known = config.models.find((m) => m.id === id);
  const effort = wanted === PROVIDER_DEFAULT ? null : wanted ?? known?.effort ?? null;
  return {
    id,
    name: known?.name ?? id,
    effort,
    label: effort ? `${id}@${effort}` : id,
    inputPrice: price(known?.inputPrice),
    outputPrice: price(known?.outputPrice),
  };
}

/** Resolve specs, or every configured model when there are none; the same model twice counts once. */
export function selectModels(specs, config) {
  // A list may hold one id at several efforts, so configured entries resolve against themselves.
  const all = specs.length
    ? specs.map((spec) => resolveModel(spec, config))
    : config.models.map((m) => resolveModel(m.id, { models: [m] }));
  if (!all.length) throw new UsageError('No models to run', 'Name one with -m provider/model');
  return [...new Map(all.map((m) => [m.label, m])).values()];
}

/**
 * Folder-safe name per model label. Two labels that would share a name get a hash, so trials never overwrite each other.
 * @param {{label:string}[]} models
 * @returns {Map<string, string>}
 */
export function modelSlugs(models) {
  const plain = (label) => label.replace(/[^A-Za-z0-9.]+/g, '-').replace(/^[-.]+|-+$/g, '').toLowerCase() || 'model';
  const count = new Map();
  for (const { label } of models) count.set(plain(label), (count.get(plain(label)) ?? 0) + 1);
  return new Map(models.map(({ label }) => {
    const slug = plain(label);
    if (count.get(slug) === 1) return [label, slug];
    return [label, `${slug}-${createHash('sha256').update(label).digest('hex').slice(0, 6)}`];
  }));
}
