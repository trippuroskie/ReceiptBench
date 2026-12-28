import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdapter, parseRetryAfter, scrub } from '../lib/adapters/openrouter.mjs';
import { EXPECTED, KEY, completion, startServer } from './fixtures.mjs';

const REQUEST = {
  model: { id: 'acme/fast', effort: null, label: 'acme/fast' }, prompt: 'Read it.', image: { base64: 'QUJD', mimeType: 'image/jpeg' },
  maxTokens: 500, timeoutMs: 5000, jsonMode: false, attempt: 1, task: { id: 'task-a', expected: EXPECTED },
};

async function call(t, reply, overrides = {}) {
  const server = await startServer(t, reply);
  const adapter = createAdapter({ apiKey: KEY, baseUrl: server.baseUrl });
  const outcome = await adapter.complete({ ...REQUEST, ...overrides }).then((value) => ({ value }), (error) => ({ error }));
  return { ...outcome, requests: server.requests };
}

test('sends one message with the prompt and the image, and nothing about the answer', async (t) => {
  const { requests } = await call(t, () => ({ json: completion() }));
  const [{ url, method, headers, body }] = requests;
  assert.equal(`${method} ${url}`, 'POST /api/v1/chat/completions');
  assert.equal(headers.authorization, `Bearer ${KEY}`);
  assert.equal(headers['x-title'], 'ReceiptBench');
  assert.deepEqual(body, {
    model: 'acme/fast',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Read it.' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } }] }],
    max_tokens: 500,
  });
});

test('sends effort and JSON mode only when they are set', async (t) => {
  const { requests } = await call(t, () => ({ json: completion() }), { model: { id: 'acme/smart', effort: 'low' }, jsonMode: true });
  assert.deepEqual(requests[0].body.reasoning, { effort: 'low' });
  assert.deepEqual(requests[0].body.response_format, { type: 'json_object' });
});

test('reads text, tokens, reported cost, provider and time', async (t) => {
  const { value } = await call(t, () => ({ json: completion('hello') }));
  const { latencyMs, ...rest } = value;
  assert.ok(latencyMs > 0 && latencyMs < 5000);
  assert.deepEqual(rest, { text: 'hello', usage: { inputTokens: 1000, outputTokens: 200, reasoningTokens: 50 }, costUsd: 0.0042, provider: 'Acme Cloud', finishReason: 'stop' });
});

test('joins content parts, and leaves an unreported cost empty', async (t) => {
  const { value } = await call(t, () => ({ json: completion([{ type: 'text', text: '{"a"' }, { type: 'text', text: ':1}' }], { usage: { prompt_tokens: 5, completion_tokens: 6 } }) }));
  assert.equal(value.text, '{"a":1}');
  assert.equal(value.costUsd, null);
  assert.equal(value.usage.reasoningTokens, 0);
});

test('with a provider key of their own, the provider part of the cost counts too', async (t) => {
  const { value } = await call(t, () => ({ json: completion('x', { usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.001, is_byok: true, cost_details: { upstream_inference_cost: 0.02 } } }) }));
  assert.ok(Math.abs(value.costUsd - 0.021) < 1e-12);
});

test('429 can be retried and carries Retry-After', async (t) => {
  const { error } = await call(t, () => ({ status: 429, headers: { 'retry-after': '7' }, json: { error: { code: 429, message: 'Slow down' } } }));
  assert.equal(error.kind, 'http');
  assert.equal(error.httpStatus, 429);
  assert.equal(error.retryAfterMs, 7000);
  assert.equal(error.retryable, true);
  assert.equal(error.fatal, false);
});

test('401, 402 and 403 stop the job; 400 only fails the trial; 5xx and 408 can be retried', async (t) => {
  for (const [status, retryable, fatal] of [[401, false, true], [402, false, true], [403, false, true], [400, false, false], [404, false, false], [408, true, false], [503, true, false]]) {
    const { error } = await call(t, () => ({ status, json: { error: { code: status, message: 'No' } } }));
    assert.deepEqual([status, error.httpStatus, error.retryable, error.fatal], [status, status, retryable, fatal]);
  }
});

test('HTTP 200 with an error inside is an error with the code from the body', async (t) => {
  const outer = await call(t, () => ({ json: { error: { code: 502, message: 'Provider down', metadata: { provider_name: 'Acme', raw: 'boom' } }, user_id: 'user_secret' } }));
  assert.equal(outer.error.httpStatus, 502);
  assert.equal(outer.error.retryable, true);
  assert.match(outer.error.message, /Provider down - provider Acme - boom/);
  assert.doesNotMatch(outer.error.message, /user_secret/);
  const inChoice = await call(t, () => ({ json: { choices: [{ error: { code: 'bad', message: 'Broke off' }, message: { content: '{' } }] } }));
  assert.equal(inChoice.error.httpStatus, 200);
  assert.equal(inChoice.error.retryable, false);
  const html = await call(t, () => ({ text: '<html>' }));
  assert.match(html.error.message, /not JSON/);
});

test('a slow reply is a timeout, a dropped connection a network error, and both can be retried', async (t) => {
  const slow = await call(t, () => null, { timeoutMs: 60 });
  assert.deepEqual([slow.error.kind, slow.error.retryable], ['timeout', true]);
  const dropped = await call(t, () => ({ destroy: true }));
  assert.deepEqual([dropped.error.kind, dropped.error.retryable], ['network', true]);
});

test('an abort from outside is not a timeout and is not retried', async (t) => {
  const { error } = await call(t, () => null, { signal: AbortSignal.timeout(40) });
  assert.deepEqual([error.kind, error.retryable], ['aborted', false]);
});

test('no error message holds the key, not even where the cut at 300 characters falls inside it', async (t) => {
  for (let pad = 230; pad <= 300; pad += 7) {
    const { error } = await call(t, () => ({ status: 400, text: `${'x'.repeat(pad)}${KEY} ${'y'.repeat(200)}` }));
    assert.doesNotMatch(error.message, /sk-or|test0123/);
    assert.ok(error.message.length < 400);
  }
  const { value } = await call(t, () => ({ json: completion(`your key is ${KEY}`) }));
  assert.equal(value.text, 'your key is [key]');
  assert.equal(scrub('other sk-or-v1-abc-def.', null), 'other [key].');
  assert.throws(() => createAdapter({ apiKey: `${KEY}\nx` }), (error) => !error.message.includes('test0123'));
});

test('Retry-After can be seconds or a date', () => {
  assert.equal(parseRetryAfter('1.5'), 1500);
  assert.equal(parseRetryAfter('Thu, 01 Jan 2026 00:00:10 GMT', Date.parse('2026-01-01T00:00:00Z')), 10_000);
  assert.equal(parseRetryAfter('soon'), null);
  assert.equal(parseRetryAfter(null), null);
});
