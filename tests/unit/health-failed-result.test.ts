/**
 * A health check that throws becomes one UNHEALTHY result built by `failedCheckResult`
 * (SPEC FR-5): the message names the cause even when a non-Error was thrown. Before, three
 * copies wrote "Unknown error" for a thrown string, hiding the cause the `error` field held.
 */
import { describe, expect, it } from 'vitest';
import { HealthCheckService } from '../../src/health/health-check-service.js';
import { EmbeddingCoverageHealthCheck } from '../../src/health/embedding-coverage-health-check.js';
import { EmbeddingServiceHealthCheck } from '../../src/health/embedding-service-health-check.js';
import { HealthCheckSeverity, HealthStatus } from '../../src/health/types.js';

describe('failed health check result (SPEC FR-5)', () => {
  it('HealthCheckService: a thrown string is named in the message', async () => {
    const service = new HealthCheckService({ enabled: true, timeout: 1000 });
    service.getRegistry().register({
      name: 'db',
      tags: ['core'],
      // A non-Error rejection is what this pins, so the lint rule is off for this line.
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      check: () => Promise.reject('db gone'),
    });

    const result = await service.check('db');

    expect(result).toMatchObject({
      name: 'db',
      status: HealthStatus.UNHEALTHY,
      message: 'Health check failed: db gone',
      severity: HealthCheckSeverity.HIGH,
      tags: ['core'],
    });
    expect(result.error?.message).toBe('db gone');
    expect(result.duration).toBeGreaterThanOrEqual(0);
  });

  it('embedding coverage: a thrown string is named in the message', async () => {
    const check = new EmbeddingCoverageHealthCheck({
      getTotalVectors: () => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- a thrown string is the case
        throw 'vectors table locked';
      },
      getPatternCount: () => 1,
    });

    const result = await check.check();

    expect(result.status).toBe(HealthStatus.UNHEALTHY);
    expect(result.message).toBe('Embedding coverage check failed: vectors table locked');
    expect(result.error?.message).toBe('vectors table locked');
  });

  it('embedding service: an Error keeps its message', async () => {
    const check = new EmbeddingServiceHealthCheck({
      isReady: () => Promise.reject(new Error('model missing')),
    } as never);

    const result = await check.check();

    expect(result.status).toBe(HealthStatus.UNHEALTHY);
    expect(result.message).toBe('Embedding service check failed: model missing');
    expect(result.severity).toBe(HealthCheckSeverity.HIGH);
  });
});
