/**
 * SPEC BR-19: the server config reads `LOG_LEVEL` through the same level-name parser as the
 * global loggers, so `LOG_LEVEL=DEBUG` sets every logger to debug, not just some of them.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { MCPServerConfigBuilder } from '../../src/core/config-builder.js';

describe('MCPServerConfigBuilder.fromEnvironment — LOG_LEVEL (BR-19)', () => {
  const previous = process.env.LOG_LEVEL;

  afterEach(() => {
    if (previous === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = previous;
  });

  const levelFor = (value: string | undefined) => {
    if (value === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = value;
    return MCPServerConfigBuilder.fromEnvironment().build().logLevel;
  };

  it('accepts any case and surrounding whitespace', () => {
    expect(levelFor('DEBUG')).toBe('debug');
    expect(levelFor(' Warn ')).toBe('warn');
    expect(levelFor('error')).toBe('error');
  });

  it('maps fatal to error, the strictest level the server config has', () => {
    expect(levelFor('FATAL')).toBe('error');
  });

  it('keeps the info default for unset or unknown values', () => {
    expect(levelFor(undefined)).toBe('info');
    expect(levelFor('verbose')).toBe('info');
  });
});
