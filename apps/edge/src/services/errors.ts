/**
 * A dependency the request needs is missing or failing: a secret that was
 * never set, a Durable Object or limiter that threw. The error handler answers
 * 503 with a message that names none of it (plan: "a DO stub error gives REST
 * 503"; "any limiter error → 503, never let through").
 */
export class ServiceUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ServiceUnavailableError';
  }
}
