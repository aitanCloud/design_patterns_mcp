/**
 * T9: Fuzzy health check — RED test.
 * Asserts that a FuzzyHealthCheck class exposes a `check()` method that
 * returns a structured HealthReport with sub-checks (membership bounds,
 * rule activation, calibration record).
 */
import { describe, it, expect, vi } from 'vitest';
import { FuzzyHealthCheck } from '../../src/services/fuzzy-health-check.js';

describe('FuzzyHealthCheck', () => {
  it('returns a report with three sub-checks', async () => {
    const checker = new FuzzyHealthCheck();
    const report = await checker.check();

    expect(report).toBeDefined();
    expect(Array.isArray(report.checks)).toBe(true);
    expect(report.checks.length).toBeGreaterThanOrEqual(3);

    const names = report.checks.map((c) => c.name);
    expect(names).toContain('membership-function-bounds');
    expect(names).toContain('inference-rules-active');
    expect(names).toContain('calibration-record');

    for (const c of report.checks) {
      expect(['healthy', 'warning', 'unhealthy']).toContain(c.status);
      expect(typeof c.durationMs).toBe('number');
    }
  });

  it('reports overall status aggregating the sub-checks', async () => {
    const checker = new FuzzyHealthCheck();
    const report = await checker.check();
    expect(['healthy', 'warning', 'unhealthy']).toContain(report.overallStatus);
  });

  // check() is Promise-returning: a failing sub-check must reject, never throw synchronously,
  // so `.catch()` / `.then(_, onError)` callers see it.
  it('turns a throwing sub-check into a rejected promise', async () => {
    const checker = new FuzzyHealthCheck();
    vi.spyOn(
      checker as unknown as { checkInferenceRulesActive: () => unknown },
      'checkInferenceRulesActive'
    ).mockImplementation(() => {
      throw new Error('engine exploded');
    });

    let pending: Promise<unknown> | undefined;
    expect(() => {
      pending = checker.check();
    }).not.toThrow();
    await expect(pending).rejects.toThrow('engine exploded');
  });
});
