import { DEFAULT_BASE_URL } from './adapters/openrouter.mjs';

/** Models are retired without much notice, so this asks OpenRouter's public list; it needs no key and costs nothing. */
export async function fetchCatalog({ baseUrl = DEFAULT_BASE_URL, timeoutMs = 30_000 } = {}) {
  let response;
  try {
    response = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new Error(`Can't reach OpenRouter's model list: ${error.cause?.code ?? error.message}`);
  }
  if (!response.ok) throw new Error(`OpenRouter's model list answered HTTP ${response.status}`);
  const { data } = await response.json();
  if (!Array.isArray(data)) throw new Error("OpenRouter's model list has an unexpected shape");
  return data;
}

const perMillion = (price) => Number((Number(price) * 1e6).toPrecision(6));

/**
 * What is wrong with one model, in words. Empty when it is ready to run.
 * @param {import('./models.mjs').Model} model
 * @param {object[]} catalog
 * @returns {string[]}
 */
export function checkModel(model, catalog) {
  const entry = catalog.find((candidate) => candidate.id === model.id);
  if (!entry) return ['not on OpenRouter (retired or misspelled)'];
  const problems = [];
  if (entry.expiration_date) problems.push(`will be retired on ${entry.expiration_date}`);
  if (!entry.architecture?.input_modalities?.includes('image')) problems.push('does not take images');
  const efforts = entry.reasoning?.supported_efforts;
  if (model.effort && !efforts?.includes(model.effort)) {
    problems.push(`does not list effort "${model.effort}" (${efforts?.length ? `it has ${efforts.join(', ')}` : 'it has none'})`);
  }
  for (const [label, listed, live] of [['input', model.inputPrice, entry.pricing?.prompt], ['output', model.outputPrice, entry.pricing?.completion]]) {
    const now = perMillion(live);
    if (Number.isFinite(now) && listed !== now) problems.push(`${label} price is $${now} per 1M tokens${listed === null ? '' : `, models.json says $${listed}`}`);
  }
  return problems;
}
