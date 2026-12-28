import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const KEY = 'sk-or-v1-test0123456789abcdef';
export const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

export const EXPECTED = {
  merchant: 'Paper Lantern Cafe', zip: '80999', city: 'Springfield', state: 'CO', date: '2026-01-15',
  items: [
    { item: 'Green Tea', price: 7, quantity: 2, unit_price: 3.5 },
    { item: 'Plum Tart', price: 5.25, quantity: 1, unit_price: 5.25 },
  ],
  summary: { subtotal: 12.25, tax: 0.98, total: 13.23 },
};

/** Priced so that one request's worst case is easy to follow in budget tests. */
export const MODELS = {
  models: [
    { id: 'acme/fast', name: 'Fast', inputPrice: 1, outputPrice: 10, effort: null },
    { id: 'acme/smart', name: 'Smart', inputPrice: 2, outputPrice: 20, effort: 'low' },
  ],
};

export async function tempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'receiptbench-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** @param {Record<string, {meta?:object, expected?:any, image?:Buffer|null}>} tasks */
export async function writeDataset(dir, tasks) {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'dataset.json'), JSON.stringify({ name: 'tiny', version: '1', description: 'For tests', license: 'MIT' }));
  for (const [id, { meta = {}, expected = EXPECTED, image = JPEG }] of Object.entries(tasks)) {
    await mkdir(path.join(dir, id), { recursive: true });
    await writeFile(path.join(dir, id, 'task.json'), JSON.stringify({ id, description: '', tags: [], image: 'receipt.jpg', ...meta }));
    await writeFile(path.join(dir, id, 'expected.json'), typeof expected === 'string' ? expected : JSON.stringify(expected));
    if (image) await writeFile(path.join(dir, id, 'receipt.jpg'), image);
  }
  return dir;
}

/** A stand-in repo root with two models, a prompt and a two-task dataset called starter. */
export async function tempRoot(t) {
  const root = await tempDir(t);
  await mkdir(path.join(root, 'prompts'));
  await writeFile(path.join(root, 'prompts/bill-split-v1.txt'), 'Read the bill.');
  await writeFile(path.join(root, 'models.json'), JSON.stringify(MODELS));
  await writeDataset(path.join(root, 'datasets/starter'), { 'task-a': {}, 'task-b': {} });
  return root;
}

export const completion = (content = JSON.stringify(EXPECTED), extra = {}) => ({
  id: 'gen-1',
  provider: 'Acme Cloud',
  choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1000, completion_tokens: 200, completion_tokens_details: { reasoning_tokens: 50 }, cost: 0.0042 },
  ...extra,
});

/**
 * A fake OpenRouter on 127.0.0.1. `reply(body, n)` gives {status, headers, json|text}, or null to never answer.
 */
export async function startServer(t, reply) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push({ url: req.url, method: req.method, headers: req.headers, body });
      const answer = reply(body, requests.length);
      if (!answer) return;
      if (answer.destroy) return void req.socket.destroy();
      res.writeHead(answer.status ?? 200, { 'content-type': 'application/json', ...answer.headers });
      res.end(answer.text ?? JSON.stringify(answer.json));
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { requests, baseUrl: `http://127.0.0.1:${server.address().port}/api/v1` };
}
