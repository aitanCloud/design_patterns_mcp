/**
 * SPEC §9 Observability: `toError` is the one way a caught value becomes an `Error` for logging
 * or rethrowing (it replaced 63 inline copies of `e instanceof Error ? e : new Error(String(e))`).
 */
import { describe, expect, it } from 'vitest';
import { toError } from '../../src/utils/type-guards.js';

describe('toError', () => {
  it('returns an Error (or subclass) unchanged', () => {
    const error = new TypeError('bad');
    expect(toError(error)).toBe(error);
  });

  it('wraps a non-Error value with its string form', () => {
    expect(toError('disk full')).toEqual(new Error('disk full'));
    expect(toError(42).message).toBe('42');
    expect(toError(undefined).message).toBe('undefined');
    expect(toError({ code: 'E1' }).message).toBe('[object Object]');
  });
});
