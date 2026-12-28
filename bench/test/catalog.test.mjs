import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { checkModel, fetchCatalog } from '../lib/catalog.mjs';

const model = { id: 'acme/fast', effort: null, inputPrice: 0.25, outputPrice: 1.5 };
const entry = {
  id: 'acme/fast',
  architecture: { input_modalities: ['text', 'image'] },
  pricing: { prompt: '0.00000025', completion: '0.0000015' },
  reasoning: { supported_efforts: ['low', 'high'] },
};

test('a listed model with the same prices has no problems', () => {
  assert.deepEqual(checkModel(model, [entry]), []);
  assert.deepEqual(checkModel({ ...model, effort: 'low' }, [entry]), []);
});

test('it names a retired model, a text-only one, an unknown effort and a new price', () => {
  assert.match(checkModel(model, [])[0], /not on OpenRouter/);
  assert.match(checkModel(model, [{ ...entry, architecture: { input_modalities: ['text'] } }])[0], /does not take images/);
  assert.match(checkModel({ ...model, effort: 'max' }, [entry])[0], /it has low, high/);
  assert.match(checkModel({ ...model, inputPrice: 0.1 }, [entry])[0], /input price is \$0\.25.*says \$0\.1/);
  assert.match(checkModel(model, [{ ...entry, expiration_date: '2027-01-31' }])[0], /retired on 2027-01-31/);
});

test('it reads the list over HTTP and explains a failure', async (t) => {
  let status = 200;
  const server = createServer((_, response) => response.writeHead(status).end(JSON.stringify({ data: [entry] })));
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetchCatalog({ baseUrl })).length, 1);
  status = 500;
  await assert.rejects(fetchCatalog({ baseUrl }), /HTTP 500/);
});
