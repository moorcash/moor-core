import type { FastifyInstance, FastifyRequest } from 'fastify';

import { errorBody } from './errors';

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Milliseconds until the current window resets. */
  resetInMs: number;
}

/**
 * Rate limiting boundary. The in-memory limiter below suits a single process; a multi-instance deployment needs a
 * shared store (for example Redis) behind the same interface.
 */
export interface RateLimiter {
  consume(key: string): Promise<RateLimitDecision>;
}

interface Window {
  startedAt: number;
  count: number;
}

/**
 * Fixed-window counter. Keys are held in memory only for the current window and are never logged or stored.
 *
 * Memory is bounded: windows are kept in start order, so expired ones are dropped from the front, and once
 * `maxKeys` clients are tracked the oldest window is dropped to make room. Under a flood of distinct addresses that
 * can reset an older client's count early, which is the price of not growing without limit.
 */
export class InMemoryRateLimiter implements RateLimiter {
  readonly #windows = new Map<string, Window>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
    private readonly maxKeys = 10_000,
  ) {}

  get trackedKeys(): number {
    return this.#windows.size;
  }

  consume(key: string): Promise<RateLimitDecision> {
    const now = this.now();
    this.#evictExpired(now);
    let window = this.#windows.get(key);
    if (!window) {
      if (this.#windows.size >= this.maxKeys) this.#evictOldest();
      window = { startedAt: now, count: 0 };
      this.#windows.set(key, window);
    }
    window.count += 1;
    return Promise.resolve({
      allowed: window.count <= this.limit,
      limit: this.limit,
      remaining: Math.max(0, this.limit - window.count),
      resetInMs: window.startedAt + this.windowMs - now,
    });
  }

  // Insertion order is start order, so the scan stops at the first window that is still open.
  #evictExpired(now: number): void {
    for (const [key, window] of this.#windows) {
      if (now - window.startedAt < this.windowMs) return;
      this.#windows.delete(key);
    }
  }

  #evictOldest(): void {
    const oldest = this.#windows.keys().next();
    if (!oldest.done) this.#windows.delete(oldest.value);
  }
}

/** Probes are exempt so an orchestrator's health checks never get throttled. */
const EXEMPT_PATHS = new Set(['/health', '/ready', '/metrics']);

export function registerRateLimit(
  app: FastifyInstance,
  limiter: RateLimiter,
  keyFor: (request: FastifyRequest) => string = (request) => request.ip,
): void {
  app.addHook('onRequest', async (request, reply) => {
    if (EXEMPT_PATHS.has(request.url.split('?', 1)[0] ?? '')) {
      return;
    }
    const decision = await limiter.consume(keyFor(request));
    void reply.header('ratelimit-limit', decision.limit);
    void reply.header('ratelimit-remaining', decision.remaining);
    void reply.header('ratelimit-reset', Math.ceil(decision.resetInMs / 1000));
    if (!decision.allowed) {
      await reply
        .status(429)
        .header('retry-after', Math.ceil(decision.resetInMs / 1000))
        .send(errorBody('RATE_LIMITED', 'Too many requests. Try again shortly.', request));
    }
  });
}
