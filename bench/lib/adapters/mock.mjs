import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { AdapterError } from './openrouter.mjs';

/** Same text, same sequence of numbers in [0, 1). */
export function seededRandom(text) {
  let state = createHash('sha256').update(text).digest().readUInt32LE(0);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Each label gets its own made-up character: how often it slips, and how fast it is. */
function character(label) {
  const random = seededRandom(`model ${label}`);
  return { slip: 0.01 + random() * 0.14, medianMs: 900 + random() * 5000, spread: 0.1 + random() * 0.4 };
}

const round = (value) => Math.round(value * 100) / 100;

function addMistakes(expected, slip, random) {
  const answer = structuredClone(expected);
  const slips = () => random() < slip;
  answer.items = answer.items.flatMap((item) => {
    if (random() < slip / 3) return [];
    const copy = { ...item };
    if (slips()) copy.item = copy.item.slice(0, Math.max(2, Math.ceil(copy.item.length * 0.4)));
    if (random() < slip / 2) copy.price = round(copy.price + (random() < 0.5 ? 1 : 0.1));
    if (random() < slip / 2) copy.quantity += 1;
    return [copy];
  });
  if (answer.date && slips()) delete answer.date;
  if (answer.merchant && random() < slip / 2) answer.merchant = 'Receipt';
  if (answer.summary && !answer.summary.gratuity && random() < slip / 2) answer.summary.gratuity = 5;
  if (answer.summary?.tax && random() < slip / 2) answer.summary.tax = round(answer.summary.tax + 0.3);
  return answer;
}

/**
 * Free stand-in for demos and tests. Its answers, times and token counts are made up.
 * @param {{sleepScale?:number}} [opts] share of the made-up latency that is really waited
 */
export function createAdapter({ sleepScale = 0.005 } = {}) {
  return {
    name: 'mock',
    paid: false,
    needsKey: false,
    async complete({ model, task, attempt, signal }) {
      const { slip, medianMs, spread } = character(model.label);
      const random = seededRandom(`${model.label}|${task.id}|${attempt}`);
      const wave = Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
      const latencyMs = Math.round(medianMs * Math.exp(spread * wave));
      try {
        await sleep(latencyMs * sleepScale, undefined, { signal });
      } catch {
        throw new AdapterError({ kind: 'aborted', message: 'Interrupted' });
      }
      const json = JSON.stringify(addMistakes(task.expected, slip, random), null, 2);
      const text = random() < slip / 10 ? 'Sorry, I could not read this receipt.' : random() < 0.3 ? `\`\`\`json\n${json}\n\`\`\`` : json;
      const reasoningTokens = model.effort && model.effort !== 'none' ? Math.round(100 + random() * 300) : 0;
      return {
        text,
        usage: { inputTokens: Math.round(1800 + random() * 400), outputTokens: Math.ceil(text.length / 3) + reasoningTokens, reasoningTokens },
        costUsd: null,
        provider: 'mock',
        finishReason: 'stop',
        latencyMs,
      };
    },
  };
}
