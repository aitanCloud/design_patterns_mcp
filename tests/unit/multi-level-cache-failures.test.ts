/**
 * SPEC BR-20: the multi-level cache is best-effort, but never silent. Every L2 (Redis) or L3
 * (SQLite) failure is logged as a warning naming the level, the operation and the cause, and the
 * call still answers from the other levels. An L3 whose table setup fails is switched off, so
 * later calls do not fail again on the missing table.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { DatabaseManager } from '../../src/services/database-manager.js';
import { logger } from '../../src/services/logger.js';
import { MultiLevelCache } from '../../src/services/multi-level-cache.js';
import type { MultiLevelCacheConfig } from '../../src/types/cache-types.js';

const SERVICE = 'multi-level-cache';

function config(overrides: Partial<MultiLevelCacheConfig> = {}): Partial<MultiLevelCacheConfig> {
  return {
    l1: { maxSize: 10, defaultTTL: 60_000, enableMetrics: true },
    l2: { enabled: false, defaultTTL: 60_000 },
    l3: { enabled: true, defaultTTL: 60_000 },
    global: {
      defaultTTL: 60_000,
      writeStrategy: 'write-through',
      telemetryEnabled: false,
      compressionEnabled: false,
    },
    ...overrides,
  };
}

function fakeDb(impl: { execute?: (sql: string) => void; query?: (sql: string) => unknown[] }) {
  const execute = vi.fn((sql: string) => impl.execute?.(sql));
  const query = vi.fn((sql: string) => impl.query?.(sql) ?? []);
  return { db: { execute, query } as unknown as DatabaseManager, execute, query };
}

/** Make the cache believe Redis is connected through `client`. */
function withRedis(cache: MultiLevelCache, client: Record<string, unknown>) {
  const internals = cache as unknown as { redisClient: unknown; redisConnected: boolean };
  internals.redisClient = client;
  internals.redisConnected = true;
}

const boom = () => Promise.reject(new Error('redis down'));

describe('MultiLevelCache failures are logged (BR-20)', () => {
  let warn: MockInstance<typeof logger.warn>;

  beforeEach(() => {
    warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const warned = (fragment: string) =>
    warn.mock.calls.some(
      ([service, message]) => service === SERVICE && String(message).includes(fragment)
    );

  it('L2 enabled without a Redis client library is logged once', async () => {
    const cache = new MultiLevelCache(
      undefined,
      undefined,
      config({ l2: { enabled: true, defaultTTL: 60_000, host: 'localhost', port: 6379 } })
    );
    // Resolving the missing client takes over 1 s (waitFor's default) when the suite loads the CPU.
    await vi.waitFor(() => expect(warned('L2 disabled')).toBe(true), { timeout: 10_000 });
    expect(warn.mock.calls.filter(c => String(c[1]).includes('L2 disabled'))).toHaveLength(1);
    await cache.shutdown();
  });

  it('a failed L3 table setup is logged and switches L3 off', async () => {
    const { db, execute, query } = fakeDb({
      execute: () => {
        throw new Error('disk I/O error');
      },
    });
    const cache = new MultiLevelCache(db, undefined, config());
    expect(warned('L3 setup failed')).toBe(true);

    execute.mockClear();
    await cache.set('k', 'v');
    expect(await cache.get('k')).toBe('v'); // served by L1
    expect(await cache.get('missing')).toBeNull();
    expect(execute).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('L3 write, read, delete and clear failures are logged; the call still answers', async () => {
    const { db } = fakeDb({
      execute: sql => {
        if (!/CREATE/.test(sql)) throw new Error('database is locked');
      },
      query: () => {
        throw new Error('database is locked');
      },
    });
    const cache = new MultiLevelCache(db, undefined, config());

    await expect(cache.set('k', 'v')).resolves.toBeUndefined();
    expect(warned('L3 write failed')).toBe(true);

    expect(await cache.get('absent')).toBeNull();
    expect(warned('L3 read failed')).toBe(true);

    expect(await cache.delete('k')).toBe(true); // deleted from L1
    expect(warned('L3 delete failed')).toBe(true);

    await expect(cache.clear()).resolves.toBeUndefined();
    expect(warned('L3 clear failed')).toBe(true);

    expect(await cache.getL3Stats()).toBeNull();
    expect(warned('L3 stats failed')).toBe(true);
  });

  it('the warning carries the cause and the key', async () => {
    const { db } = fakeDb({
      execute: sql => {
        if (/INSERT/.test(sql)) throw new Error('database is locked');
      },
    });
    const cache = new MultiLevelCache(db, undefined, config());
    await cache.set('pattern:42', { a: 1 });
    const call = warn.mock.calls.find(c => String(c[1]).includes('L3 write failed'));
    expect(call?.[1]).toContain('pattern:42');
    expect(call?.[2]).toBeInstanceOf(Error);
    expect((call?.[2] as Error).message).toBe('database is locked');
  });

  it('L2 read, write, delete, clear, stats and shutdown failures are logged', async () => {
    const cache = new MultiLevelCache(undefined, undefined, config({}));
    withRedis(cache, {
      get: boom,
      setExAsync: boom,
      delAsync: boom,
      flushDbAsync: boom,
      pingAsync: boom,
      quit: boom,
    });

    expect(await cache.get('absent')).toBeNull();
    expect(warned('L2 read failed')).toBe(true);

    await cache.set('k', 'v');
    expect(warned('L2 write failed')).toBe(true);

    await cache.delete('k');
    expect(warned('L2 delete failed')).toBe(true);

    await cache.clear();
    expect(warned('L2 clear failed')).toBe(true);

    expect((await cache.getL2Stats())?.connected).toBe(false);
    expect(warned('L2 stats failed')).toBe(true);

    await expect(cache.shutdown()).resolves.toBeUndefined();
    expect(warned('L2 shutdown failed')).toBe(true);
  });

  it('a corrupt L3 entry is logged and treated as a miss', async () => {
    const { db } = fakeDb({
      query: () => [
        {
          data: new TextEncoder().encode('{not json').buffer,
          compressed: 0,
          algorithm: 'none',
          original_size: 9,
          access_count: 0,
        },
      ],
    });
    const cache = new MultiLevelCache(db, undefined, config());
    expect(await cache.get('k')).toBeNull();
    expect(warned('L3 entry unreadable')).toBe(true);
  });
});
