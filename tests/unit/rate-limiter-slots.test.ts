/**
 * SPEC BR-24: a refused call holds no slot, the retry time is the real one, and idle client
 * buckets are dropped, so the limiter's memory follows the active clients.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MCPRateLimiter, RateLimiter, runWithClientKey } from '../../src/utils/rate-limiter.js';

const config = { maxRequestsPerMinute: 60, maxConcurrentRequests: 50, burstLimit: 20 };

describe('rate limiter slots and buckets (SPEC BR-24)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('a refused call does not release the slot of the call still running', async () => {
    const limiter = new MCPRateLimiter({ ...config, maxConcurrentRequests: 1 });
    let finish: () => void = () => undefined;
    const running = new Promise<void>(resolve => {
      finish = resolve;
    });
    const call = limiter.wrapToolHandler(() => running, 'find_patterns');

    const first = call();
    await expect(call()).rejects.toThrow(/too many concurrent requests \(1\)/);
    // The refusal above used to decrement the counter, letting this one through.
    await expect(call()).rejects.toThrow(/too many concurrent requests \(1\)/);

    finish();
    await first;
    await expect(call()).resolves.toBeUndefined();
  });

  it('a handler that throws releases its slot', async () => {
    const limiter = new MCPRateLimiter({ ...config, maxConcurrentRequests: 1 });
    const failing = limiter.wrapToolHandler(() => Promise.reject(new Error('boom')), 'throws');
    await expect(failing()).rejects.toThrow('boom');
    await expect(failing()).rejects.toThrow('boom');
  });

  it('names the real wait: 1 s for one token at 60 per minute, and it is enough', () => {
    const limiter = new RateLimiter({ ...config, burstLimit: 1 });
    limiter.checkLimit('k');
    limiter.completeRequest('k');

    expect(() => limiter.checkLimit('k')).toThrow('Try again in 1 seconds');
    vi.advanceTimersByTime(1000);
    expect(() => limiter.checkLimit('k')).not.toThrow();
  });

  it('a fraction of a token is not a call', () => {
    const limiter = new RateLimiter({ ...config, burstLimit: 1 });
    limiter.checkLimit('k');
    limiter.completeRequest('k');
    vi.advanceTimersByTime(100);
    expect(() => limiter.checkLimit('k')).toThrow('Rate limit exceeded');
  });

  it('drops idle client buckets, keeping one with a call in flight', async () => {
    const limiter = new RateLimiter(config);
    for (let i = 0; i < 500; i++) {
      limiter.checkLimit(`client-${i}`);
      if (i > 0) limiter.completeRequest(`client-${i}`);
    }
    expect(limiter.trackedKeys).toBe(500);

    vi.advanceTimersByTime(10 * 60_000);
    limiter.checkLimit('new-client');

    // client-0 (still running) and new-client
    expect(limiter.trackedKeys).toBe(2);
    expect(limiter.getStatus('client-0').concurrentRequests).toBe(1);
    await runWithClientKey('x', () => Promise.resolve());
  });

  it('never drops a bucket that has not refilled, even at a very low rate', () => {
    const limiter = new RateLimiter({ ...config, maxRequestsPerMinute: 1, burstLimit: 20 });
    for (let i = 0; i < 20; i++) {
      limiter.checkLimit('slow');
      limiter.completeRequest('slow');
    }
    vi.advanceTimersByTime(2 * 60_000);
    limiter.checkLimit('other');
    expect(limiter.getStatus('slow').remainingTokens).toBeCloseTo(2, 5);
  });
});
