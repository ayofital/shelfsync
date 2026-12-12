'use strict';
// Error classes that tell the job worker what to do next.

/** Worth retrying later: timeouts, 429 rate limits, 5xx, network blips. */
class RetryableError extends Error {
  constructor(message, { retryAfterMs, status } = {}) {
    super(message);
    this.name = 'RetryableError';
    this.retryAfterMs = retryAfterMs;
    this.status = status;
  }
}

/** Will never succeed as-is: bad request, unknown listing, auth rejected. */
class PermanentError extends Error {
  constructor(message, { status, body } = {}) {
    super(message);
    this.name = 'PermanentError';
    this.status = status;
    this.body = body;
  }
}

/** Raised by API handlers; turned into a JSON error response. */
class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

module.exports = { RetryableError, PermanentError, HttpError };
