/**
 * SPEC BR-17: telemetry never keeps a process alive or leaks process listeners.
 * The periodic flush timer is unref'd, each instance adds at most one `beforeExit` listener and
 * `dispose()` removes it and stops the timer, and importing the module creates no instance.
 * The child-process cases run the compiled module (built by the global setup).
 */
import { spawnSync } from 'child_process';
import path from 'path';
import { pathToFileURL } from 'url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as telemetryModule from '../../src/services/telemetry-service.js';
import { TelemetryService } from '../../src/services/telemetry-service.js';
import { logger } from '../../src/services/logger.js';

const projectRoot = path.resolve(import.meta.dirname, '..', '..');
const compiledModule = pathToFileURL(
  path.join(projectRoot, 'dist', 'services', 'telemetry-service.js')
).href;

function runNode(script: string) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 15_000,
    env: { ...process.env, LOG_LEVEL: 'error' },
  });
}

describe('TelemetryService lifecycle (BR-17)', () => {
  const created: TelemetryService[] = [];
  const make = () => {
    const service = new TelemetryService({ enabled: true });
    created.push(service);
    return service;
  };

  afterEach(() => {
    created.splice(0).forEach(s => s.dispose());
    vi.restoreAllMocks();
  });

  it('exports no module-level instance', () => {
    expect(Object.keys(telemetryModule).sort()).toEqual(['TelemetryService']);
  });

  it('adds one beforeExit listener per instance and dispose() removes it', () => {
    const baseline = process.listenerCount('beforeExit');
    const a = make();
    const b = make();
    expect(process.listenerCount('beforeExit')).toBe(baseline + 2);
    a.dispose();
    b.dispose();
    expect(process.listenerCount('beforeExit')).toBe(baseline);
  });

  it('dispose() is idempotent and flushes buffered events once', () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    const service = make();
    service.recordCacheHit('k', true);
    service.dispose();
    service.dispose();
    const flushes = info.mock.calls.filter(c => c[1] === 'Periodic telemetry flush');
    expect(flushes).toHaveLength(1);
  });

  it('a failing flush is logged, never thrown out of the timer or exit hook', () => {
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    vi.spyOn(logger, 'info').mockImplementation(() => {
      throw new Error('sink down');
    });
    const service = make();
    service.recordCacheHit('k', false);
    expect(() => service.dispose()).not.toThrow();
    expect(error).toHaveBeenCalledWith('telemetry', 'Telemetry flush failed', expect.any(Error));
  });

  it('a periodic flush logs only when events arrived since the last one', () => {
    vi.useFakeTimers();
    try {
      const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
      const flushes = () => info.mock.calls.filter(c => c[1] === 'Periodic telemetry flush').length;
      const service = make();

      vi.advanceTimersByTime(60_000);
      expect(flushes()).toBe(0); // nothing recorded yet

      service.recordCacheHit('k', true);
      vi.advanceTimersByTime(60_000);
      expect(flushes()).toBe(1);

      vi.advanceTimersByTime(180_000); // idle: retained events are not new
      expect(flushes()).toBe(1);

      service.recordCacheHit('k', false);
      vi.advanceTimersByTime(60_000);
      expect(flushes()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('importing the compiled module lets the process exit on its own', () => {
    const result = runNode(`await import(${JSON.stringify(compiledModule)});`);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
  });

  it('a live instance does not keep the process alive', () => {
    const result = runNode(
      `const { TelemetryService } = await import(${JSON.stringify(compiledModule)});
       new TelemetryService({ enabled: true });`
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
  });
});
