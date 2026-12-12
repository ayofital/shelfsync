'use strict';
// A thin wrapper around fetch that every marketplace adapter shares.
// It turns HTTP outcomes into RetryableError / PermanentError and does a couple
// of quick in-request retries for rate limits before giving up to the job queue.
const { RetryableError, PermanentError } = require('./errors');
const { sleep } = require('./backoff');

/**
 * @param {object} opts
 * @param {string} opts.baseUrl
 * @param {() => Promise<Record<string,string>>} [opts.headers] called per request (lets adapters inject fresh tokens)
 * @param {number} [opts.timeoutMs]
 * @param {number} [opts.quickRetries] immediate retries on 429 (honouring Retry-After) before failing
 */
function createHttpClient({ baseUrl, headers = async () => ({}), timeoutMs = 10_000, quickRetries = 2 }) {
  async function request(method, path, { query, body, extraHeaders } = {}) {
    const url = new URL(baseUrl.replace(/\/$/, '') + path);
    for (const [k, v] of Object.entries(query || {})) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(url, {
          method,
          headers: { 'content-type': 'application/json', accept: 'application/json', ...(await headers()), ...extraHeaders },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        throw new RetryableError(`${method} ${url.pathname} network error: ${err.message}`);
      }
      const text = await res.text();
      const data = text ? safeJson(text) : null;
      if (res.ok) return { status: res.status, data, headers: res.headers };

      if (res.status === 429 || res.status >= 500) {
        const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
        if (res.status === 429 && attempt < quickRetries && (retryAfterMs ?? 0) <= 5_000) {
          await sleep(retryAfterMs ?? 250 * (attempt + 1));
          continue;
        }
        throw new RetryableError(`${method} ${url.pathname} -> ${res.status}`, { status: res.status, retryAfterMs });
      }
      throw new PermanentError(`${method} ${url.pathname} -> ${res.status}: ${text.slice(0, 300)}`, { status: res.status, body: data });
    }
  }

  return {
    get: (p, o) => request('GET', p, o),
    post: (p, o) => request('POST', p, o),
    put: (p, o) => request('PUT', p, o),
    patch: (p, o) => request('PATCH', p, o),
  };
}

function safeJson(text) {
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

function parseRetryAfter(value) {
  if (!value) return undefined;
  const secs = Number(value);
  if (!Number.isNaN(secs)) return secs * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

module.exports = { createHttpClient, parseRetryAfter };
