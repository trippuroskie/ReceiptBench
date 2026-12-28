export const IMAGE_TOKENS = 2000;
// Providers count a full-size photo very differently; this is the high end.
export const MAX_IMAGE_TOKENS = 5000;
const ANSWER_TOKENS = 500;
// Rough reasoning sizes for one receipt, only used for the "likely" figure.
const REASONING_TOKENS = { none: 0, minimal: 50, low: 300, medium: 1000, high: 2500, xhigh: 4000, max: 6000 };
const DEFAULT_REASONING = 300;

/** About four characters per token in English. */
export const promptTokens = (prompt) => Math.ceil(prompt.length / 4);

/**
 * @param {{inputPrice:number|null, outputPrice:number|null}} model
 * @returns {number|null} USD, null when the price is unknown
 */
export function priceTokens(model, inputTokens, outputTokens) {
  if (model.inputPrice == null || model.outputPrice == null) return null;
  return (inputTokens * model.inputPrice + outputTokens * model.outputPrice) / 1e6;
}

/** Cost of one request whose reply uses every allowed token. */
export function worstCaseUsd(model, { prompt, maxTokens }) {
  return priceTokens(model, MAX_IMAGE_TOKENS + promptTokens(prompt), maxTokens);
}

/**
 * @param {{models:import('./models.mjs').Model[], tasks:number|any[], attempts:number, prompt:string, maxTokens:number,
 *   trialCounts?:Map<string, number>}} opts trialCounts (per label) replaces tasks x attempts, for a resumed job
 */
export function estimateCost({ models, tasks, attempts, prompt, maxTokens, trialCounts }) {
  const taskCount = Array.isArray(tasks) ? tasks.length : tasks;
  const rows = models.map((model) => {
    const trials = trialCounts ? trialCounts.get(model.label) ?? 0 : taskCount * attempts;
    const reasoning = model.effort ? REASONING_TOKENS[model.effort] : DEFAULT_REASONING;
    const likely = priceTokens(model, IMAGE_TOKENS + promptTokens(prompt), Math.min(maxTokens, ANSWER_TOKENS + reasoning));
    const max = worstCaseUsd(model, { prompt, maxTokens });
    return { label: model.label, trials, likelyUsd: likely === null ? null : likely * trials, maxUsd: max === null ? null : max * trials };
  });
  const unknown = rows.filter((r) => r.maxUsd === null && r.trials > 0).map((r) => r.label);
  const sum = (key) => (unknown.length ? null : rows.reduce((total, r) => total + (r[key] ?? 0), 0));
  return { models: rows, total: { trials: rows.reduce((n, r) => n + r.trials, 0), likelyUsd: sum('likelyUsd'), maxUsd: sum('maxUsd') }, unknown };
}
