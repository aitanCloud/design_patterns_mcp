/**
 * HealthCheckService runs every check against a timeout (SPEC FR-5). checkAll,
 * checkByTags and check(name) now share one runner (D4); these tests pin its
 * behaviour and the fix for the timer leak the three copies had: the timeout's
 * setTimeout was never cleared, so each completed check left a pending timer
 * (30 s by default) that kept the process alive.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HealthCheckService } from '../../src/health/health-check-service.js';
import { HealthStatus, type HealthCheck } from '../../src/health/types.js';

function check(name: string, run: () => Promise<unknown>, tags: string[] = ['t']): HealthCheck {
  return {
    name,
    tags,
    timeout: 1000,
    check: async () => {
      await run();
      return {
        name,
        status: HealthStatus.HEALTHY,
        message: 'ok',
        timestamp: new Date().toISOString(),
        duration: 0,
        tags,
      };
    },
  };
}

describe('HealthCheckService timeouts', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('leaves no pending timer after checkAll, checkByTags and check(name) finish', async () => {
    vi.useFakeTimers();
    const service = new HealthCheckService({ enabled: true, timeout: 30000 });
    service.getRegistry().register(check('fast', () => Promise.resolve()));

    await service.checkAll();
    await service.checkByTags(['t']);
    await service.check('fast');

    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports a check that exceeds its timeout as unhealthy with the timeout message', async () => {
    vi.useFakeTimers();
    const service = new HealthCheckService({ enabled: true, timeout: 30000 });
    service.getRegistry().register(check('slow', () => new Promise(() => undefined)));

    const pending = service.checkAll();
    await vi.advanceTimersByTimeAsync(1000);
    const report = await pending;

    expect(report.checks).toHaveLength(1);
    expect(report.checks[0].status).toBe(HealthStatus.UNHEALTHY);
    expect(report.checks[0].message).toBe('Health check failed: Health check timeout: slow');
    expect(report.overall).toBe(HealthStatus.UNHEALTHY);
  });

  it('reports a throwing check as unhealthy and keeps the others', async () => {
    const service = new HealthCheckService({ enabled: true, timeout: 30000 });
    service.getRegistry().register(check('ok', () => Promise.resolve()));
    service.getRegistry().register(check('bad', () => Promise.reject(new Error('db down'))));

    const report = await service.checkByTags(['t']);
    const byName = Object.fromEntries(report.checks.map(c => [c.name, c]));

    expect(byName.ok.status).toBe(HealthStatus.HEALTHY);
    expect(byName.bad.status).toBe(HealthStatus.UNHEALTHY);
    expect(byName.bad.message).toBe('Health check failed: db down');
    expect(byName.bad.error?.message).toBe('db down');
  });
});
