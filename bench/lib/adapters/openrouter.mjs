/**
 * @typedef {'timeout'|'http'|'network'|'aborted'} AdapterErrorKind
 */
export class AdapterError extends Error {
  /** @param {{kind:AdapterErrorKind, message:string, httpStatus?:number|null, retryAfterMs?:number|null, retryable?:boolean, fatal?:boolean}} details */
  constructor({ kind, message, httpStatus = null, retryAfterMs = null, retryable = false, fatal = false }) {
    super(message);
    this.name = 'AdapterError';
    Object.assign(this, { kind, httpStatus, retryAfterMs, retryable, fatal });
  }
}

export const DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1';
const MAX_ERROR_CHARS = 300;
const FATAL = {
  401: 'OpenRouter did not accept the API key',
  402: 'The OpenRouter account or key is out of credit',
  403: 'OpenRouter refused the request for this key',
};

const isRetryableStatus = (status) => status === 408 || status === 429 || (status >= 500 && status <= 599);

/** Seconds or an HTTP date, as milliseconds from now. */
export function parseRetryAfter(value, now = Date.now()) {
  if (!value) return null;
  if (/^\s*\d+(\.\d+)?\s*$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

/** Removes the key, and anything shaped like one, before the text can be cut, shown or saved. */
export function scrub(text, key) {
  const withoutKey = key ? String(text).split(key).join('[key]') : String(text);
  return withoutKey.replace(/sk-or-[\w-]+/g, '[key]');
}

const oneLine = (text) => text.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ').trim();

/** Only the message parts of an error body: OpenRouter's also carries the account's user id. */
function errorText(error) {
  if (typeof error === 'string') return error;
  const raw = error?.metadata?.raw;
  const parts = [error?.message, error?.metadata?.provider_name && `provider ${error.metadata.provider_name}`, typeof raw === 'string' ? raw : null];
  return parts.filter(Boolean).join(' - ') || 'no message';
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('');
}

const amount = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);

function readCost(usage) {
  const cost = amount(usage?.cost);
  // With the user's own provider key, `cost` is only OpenRouter's fee and the provider's part is listed apart.
  const upstream = usage?.is_byok ? amount(usage.cost_details?.upstream_inference_cost) : null;
  return cost === null && upstream === null ? null : (cost ?? 0) + (upstream ?? 0);
}

export function buildRequest({ model, prompt, image, maxTokens, jsonMode }) {
  return {
    model: model.id,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: `data:${image.mimeType};base64,${image.base64}` } },
      ],
    }],
    max_tokens: maxTokens,
    ...(model.effort && { reasoning: { effort: model.effort } }),
    ...(jsonMode && { response_format: { type: 'json_object' } }),
  };
}

/** @param {{apiKey:string, baseUrl?:string}} opts */
export function createAdapter({ apiKey, baseUrl = DEFAULT_BASE_URL }) {
  if (!apiKey) throw new Error('The openrouter adapter needs an API key');
  // fetch would quote a malformed header value, key included, in its own error.
  if (/[^\x21-\x7e]/.test(apiKey)) throw new Error('The API key holds a space or another character that a key never has');
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const clean = (text) => oneLine(scrub(text, apiKey)).slice(0, MAX_ERROR_CHARS);

  const httpError = (status, detail, retryAfterMs = null) => new AdapterError({
    kind: 'http',
    httpStatus: status,
    message: `${FATAL[status] ? `${FATAL[status]} ` : ''}(HTTP ${status}): ${clean(detail)}`.trim(),
    retryAfterMs,
    retryable: isRetryableStatus(status),
    fatal: status in FATAL,
  });

  async function complete({ model, prompt, image, maxTokens, timeoutMs, jsonMode = false, signal }) {
    const body = JSON.stringify(buildRequest({ model, prompt, image, maxTokens, jsonMode }));
    const controller = new AbortController();
    let timedOut = false;
    const abort = () => controller.abort();
    const timer = setTimeout(() => { timedOut = true; abort(); }, timeoutMs);
    if (signal?.aborted) abort();
    signal?.addEventListener('abort', abort, { once: true });

    let response;
    let text;
    const started = performance.now();
    let latencyMs;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'X-Title': 'ReceiptBench' },
        body,
        signal: controller.signal,
      });
      text = await response.text();
      latencyMs = performance.now() - started;
    } catch (error) {
      // fetch has limits of its own, which --timeout can exceed.
      if (/^UND_ERR_(HEADERS|BODY)_TIMEOUT$/.test(error.cause?.code)) timedOut = true;
      if (timedOut) throw new AdapterError({ kind: 'timeout', message: `No full reply after ${Math.round((performance.now() - started) / 100) / 10}s`, retryable: true });
      if (signal?.aborted) throw new AdapterError({ kind: 'aborted', message: 'Interrupted' });
      throw new AdapterError({ kind: 'network', message: clean(error.cause?.code ?? error.cause?.message ?? error.message), retryable: true });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }

    let data = null;
    try {
      data = JSON.parse(text);
    } catch { /* handled below, where the status decides what it means */ }
    const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
    if (!response.ok) throw httpError(response.status, data?.error ? errorText(data.error) : text || response.statusText, retryAfterMs);
    if (data === null || typeof data !== 'object') throw httpError(response.status, `the reply was not JSON: ${text}`);
    const choice = data.choices?.[0];
    const error = data.error ?? choice?.error;
    if (error) {
      const code = Number(error.code);
      throw httpError(code >= 400 && code <= 599 ? code : response.status, errorText(error), retryAfterMs);
    }
    if (!choice) throw httpError(response.status, 'the reply had no choices');

    const usage = data.usage;
    return {
      text: scrub(contentText(choice.message?.content), apiKey),
      usage: usage ? {
        inputTokens: amount(usage.prompt_tokens) ?? 0,
        outputTokens: amount(usage.completion_tokens) ?? 0,
        reasoningTokens: amount(usage.completion_tokens_details?.reasoning_tokens) ?? 0,
      } : null,
      costUsd: readCost(usage),
      provider: typeof data.provider === 'string' ? clean(data.provider) : null,
      finishReason: choice.finish_reason ?? null,
      latencyMs,
    };
  }

  return { name: 'openrouter', paid: true, needsKey: true, complete };
}
