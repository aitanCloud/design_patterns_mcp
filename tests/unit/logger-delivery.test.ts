/**
 * SPEC §9 Observability, BR-19: every log line at or above the level reaches stderr when it is
 * logged, and both global loggers (`services/logger` `logger`, `utils/logger` `structuredLogger`)
 * take their level from `LOG_LEVEL`, parsed by the one `parseLogLevel`. They used to buffer
 * debug/info/warn lines until 100 had piled up and never flushed them, so a process that exited
 * first lost its warnings, and both ignored `LOG_LEVEL`.
 * The child-process cases run the compiled modules (built by the global setup).
 */
import { spawnSync } from 'child_process';
import path from 'path';
import { pathToFileURL } from 'url';
import { describe, expect, it } from 'vitest';
import { LogLevel, parseLogLevel } from '../../src/strategies/logging-strategy.js';

const projectRoot = path.resolve(import.meta.dirname, '..', '..');
const moduleUrl = (rel: string) => pathToFileURL(path.join(projectRoot, 'dist', rel)).href;

const LOGGERS = [
  { name: 'services/logger', module: 'services/logger.js', exported: 'logger' },
  { name: 'utils/logger', module: 'utils/logger.js', exported: 'structuredLogger' },
] as const;

function logFromChild(
  target: (typeof LOGGERS)[number],
  logLevelEnv: string | undefined,
  calls: string
) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.LOG_LEVEL;
  if (logLevelEnv !== undefined) env.LOG_LEVEL = logLevelEnv;
  return spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { ${target.exported}: log } = await import(${JSON.stringify(moduleUrl(target.module))});
       ${calls}`,
    ],
    { encoding: 'utf8', timeout: 15_000, env }
  );
}

describe('parseLogLevel (BR-19)', () => {
  it('maps each level name, ignoring case and whitespace', () => {
    expect(parseLogLevel('debug')).toBe(LogLevel.DEBUG);
    expect(parseLogLevel(' INFO ')).toBe(LogLevel.INFO);
    expect(parseLogLevel('Warn')).toBe(LogLevel.WARN);
    expect(parseLogLevel('error')).toBe(LogLevel.ERROR);
    expect(parseLogLevel('fatal')).toBe(LogLevel.FATAL);
  });

  it('falls back to the given default for unset or unknown values', () => {
    expect(parseLogLevel(undefined)).toBe(LogLevel.INFO);
    expect(parseLogLevel('')).toBe(LogLevel.INFO);
    expect(parseLogLevel('verbose')).toBe(LogLevel.INFO);
    expect(parseLogLevel('nonsense', LogLevel.ERROR)).toBe(LogLevel.ERROR);
  });
});

describe.each(LOGGERS)('$name global logger (BR-19)', target => {
  it('writes a single warning before the process exits', () => {
    const result = logFromChild(target, undefined, `log.warn('probe', 'lone warning line');`);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('lone warning line');
  });

  it('honours LOG_LEVEL=debug', () => {
    const result = logFromChild(target, 'debug', `log.debug('probe', 'debug line shown');`);
    expect(result.stderr).toContain('debug line shown');
  });

  it('honours LOG_LEVEL=warn: info is dropped, warn is kept', () => {
    const result = logFromChild(
      target,
      'warn',
      `log.info('probe', 'info line hidden'); log.warn('probe', 'warn line shown');`
    );
    expect(result.stderr).not.toContain('info line hidden');
    expect(result.stderr).toContain('warn line shown');
  });

  it('keeps the order of lines of different levels', () => {
    const result = logFromChild(
      target,
      'info',
      `log.info('probe', 'first line'); log.error('probe', 'second line'); log.info('probe', 'third line');`
    );
    const stderr = result.stderr;
    expect(stderr.indexOf('first line')).toBeGreaterThanOrEqual(0);
    expect(stderr.indexOf('first line')).toBeLessThan(stderr.indexOf('second line'));
    expect(stderr.indexOf('second line')).toBeLessThan(stderr.indexOf('third line'));
  });
});
