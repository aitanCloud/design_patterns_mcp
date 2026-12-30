/**
 * Rate Limiting Utilities
 * Implements token bucket algorithm to prevent abuse of MCP tool calls
 * Provides configurable limits per tool and per client
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';

const clientContext = new AsyncLocalStorage<string>();

/**
 * Run a function with a request-scoped client key (HTTP multi-tenant support).
 */
export function runWithClientKey<T>(clientKey: string, fn: () => T): T {
  return clientContext.run(clientKey, fn);
}

function resolveClientKey(): string {
  return clientContext.getStore() ?? 'default';
}

interface RateLimitConfig {
  maxRequestsPerMinute: number;
  maxConcurrentRequests: number;
  burstLimit: number;
}

/**
 * Default rate-limit thresholds chosen so a single MCP client performing
 * regular polling is NOT throttled.
 *
 * - maxRequestsPerMinute = 60 (1 request per second sustained) tolerates
 *   typical host polling cadences (1-5 s between calls).
 * - maxConcurrentRequests = 50 tolerates HTTP multi-tenant access, an
 *   IDE re-indexing multiple workspaces, or a developer running several
 *   MCP clients in parallel against a local stdio server.
 * - burstLimit = 20 lets a client fire a small spike of natural
 *   back-to-back queries (search 4 patterns in one tool call, for
 *   example) without artificial 429s.
 *
 * `maxConcurrentRequests` follows MAX_CONCURRENT_REQUESTS; the server passes the others.
 */
export const DEFAULT_RATE_LIMIT_CONFIG: RateLimitConfig = {
  maxRequestsPerMinute: 60,
  maxConcurrentRequests: 50,
  burstLimit: 20,
};

interface RateLimitState {
  tokens: number;
  lastRefill: number;
  concurrentRequests: number;
}

/** How often a call sweeps out idle buckets. */
const SWEEP_INTERVAL_MS = 60_000;

/** Token buckets by key (SPEC BR-24). */
export class RateLimiter {
  private limits: Map<string, RateLimitState> = new Map();
  private config: RateLimitConfig;
  private lastSweep = Date.now();

  constructor(config: RateLimitConfig) {
    this.config = config;
  }

  /** Number of buckets held in memory. */
  get trackedKeys(): number {
    return this.limits.size;
  }

  /**
   * Take a token and a concurrency slot for `key`, or throw. Only a call that returned holds a
   * slot, so only that call may be paired with `completeRequest`.
   */
  checkLimit(key: string): void {
    const now = Date.now();
    if (now - this.lastSweep >= SWEEP_INTERVAL_MS) this.dropIdleBuckets(now);
    const state = this.getOrCreateState(key);

    // Refill tokens based on time passed
    this.refillTokens(state, now);

    // Check concurrent requests limit
    if (state.concurrentRequests >= this.config.maxConcurrentRequests) {
      throw new McpError(
        ErrorCode.InternalError,
        `Rate limit exceeded: too many concurrent requests (${this.config.maxConcurrentRequests})`
      );
    }

    // Check token availability
    if (state.tokens < 1) {
      const resetTime = this.getResetTime(state, now);
      throw new McpError(
        ErrorCode.InternalError,
        `Rate limit exceeded. Try again in ${Math.ceil((resetTime - now) / 1000)} seconds`
      );
    }

    // Consume token and increment concurrent requests
    state.tokens--;
    state.concurrentRequests++;
  }

  /**
   * Record completion of a request (decrement concurrent counter)
   */
  completeRequest(key: string): void {
    const state = this.limits.get(key);
    if (state && state.concurrentRequests > 0) {
      state.concurrentRequests--;
    }
  }

  /**
   * Get current rate limit status for a key
   */
  getStatus(key: string): {
    remainingTokens: number;
    concurrentRequests: number;
    resetTime: number;
  } {
    const state = this.getOrCreateState(key);
    const now = Date.now();
    this.refillTokens(state, now);

    return {
      remainingTokens: Math.max(0, state.tokens),
      concurrentRequests: state.concurrentRequests,
      resetTime: this.getResetTime(state, now),
    };
  }

  /**
   * Reset rate limit state for a key (useful for testing)
   */
  reset(key: string): void {
    this.limits.delete(key);
  }

  /**
   * Forget buckets that are idle and full again: a new bucket starts full, so nothing is lost.
   * Keys come from the client (HTTP headers, tool names); without this the map only grew.
   */
  private dropIdleBuckets(now: number): void {
    this.lastSweep = now;
    for (const [key, state] of this.limits) {
      this.refillTokens(state, now);
      if (state.concurrentRequests === 0 && state.tokens >= this.config.burstLimit) {
        this.limits.delete(key);
      }
    }
  }

  private getOrCreateState(key: string): RateLimitState {
    let state = this.limits.get(key);
    if (!state) {
      state = {
        tokens: this.config.burstLimit,
        lastRefill: Date.now(),
        concurrentRequests: 0,
      };
      this.limits.set(key, state);
    }
    return state;
  }

  private refillTokens(state: RateLimitState, now: number): void {
    const timePassed = now - state.lastRefill;
    if (timePassed <= 0) {
      return;
    }
    // Fractional accumulation: with rpm=60 this yields 1 token per second
    // elapsed (timePassed/1000 * rpm/60). The previous Math.floor-based
    // implementation returned 0 for timePassed<60s and starved the bucket
    // after the initial burst was consumed. See IMPROVEMENTS_03 BUG-002.
    const tokensPerSecond = this.config.maxRequestsPerMinute / 60;
    const tokensToAdd = (timePassed / 1000) * tokensPerSecond;
    state.tokens = Math.min(this.config.burstLimit, state.tokens + tokensToAdd);
    state.lastRefill = now;
  }

  /** When the bucket holds a whole token (`now` if it already does). */
  private getResetTime(state: RateLimitState, now: number): number {
    const msPerToken = 60_000 / this.config.maxRequestsPerMinute;
    return now + Math.max(0, 1 - state.tokens) * msPerToken;
  }
}

/**
 * Rate limiting for MCP server tool calls, per client and tool.
 */
export class MCPRateLimiter {
  private limiter: RateLimiter;

  constructor(config: RateLimitConfig = DEFAULT_RATE_LIMIT_CONFIG) {
    this.limiter = new RateLimiter(config);
  }

  /**
   * Wrap a tool handler with rate limiting. A refused call never reaches `completeRequest`: it
   * holds no slot, and releasing one would free the slot of a call still running.
   */
  wrapToolHandler<T extends unknown[], R>(
    handler: (...args: T) => Promise<R>,
    toolName: string
  ): (...args: T) => Promise<R> {
    return async (...args: T): Promise<R> => {
      const key = `client:${resolveClientKey()}:tool:${toolName}`;
      this.limiter.checkLimit(key);
      try {
        return await handler(...args);
      } finally {
        this.limiter.completeRequest(key);
      }
    };
  }
}
