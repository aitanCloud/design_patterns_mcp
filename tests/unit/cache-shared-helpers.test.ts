/**
 * CacheService and MultiLevelCache share their key hashing, size estimate, entry snapshot and
 * value guards (SPEC §9, D4 of UPG-20261223192c). These tests pin the behaviour both caches
 * expose so the shared helpers cannot drift from it.
 */
import { describe, it, expect } from 'vitest';
import { CacheService } from '../../src/services/cache.js';
import { MultiLevelCache } from '../../src/services/multi-level-cache.js';
import type { SearchResult } from '../../src/repositories/interfaces.js';
import type { Pattern } from '../../src/models/pattern.js';

const pattern = {
  id: 'observer',
  name: 'Observer',
  category: 'Behavioral',
  description: 'Notify dependents',
  problem: 'Keep objects in sync',
  solution: 'Subscribe to a subject',
  tags: ['events'],
} as unknown as Pattern;

const results = [{ pattern, score: 0.9 }] as unknown as SearchResult[];

describe('CacheService', () => {
  it('search results hit only for the same query and options', () => {
    const cache = new CacheService();
    cache.setSearchResults('observer', { limit: 5 }, results);

    expect(cache.getSearchResults('observer', { limit: 5 })).toEqual(results);
    expect(cache.getSearchResults('observer', { limit: 6 })).toBeNull();
    expect(cache.getSearchResults('observer')).toBeNull();
    cache.setSearchResults('observer', {}, results);
    expect(cache.getSearchResults('observer')).toEqual(results);
  });

  it('patterns and embeddings round-trip; invalid values miss', () => {
    const cache = new CacheService();
    cache.setPattern('observer', pattern);
    cache.setEmbeddings('text', [0.1, 0.2]);
    cache.set('pattern:broken', { id: 'broken' });

    expect(cache.getPattern('observer')).toEqual(pattern);
    expect(cache.getEmbeddings('text')).toEqual([0.1, 0.2]);
    expect(cache.getPattern('broken')).toBeNull();
  });

  it('getStats lists each entry with its JSON size and access count', () => {
    const cache = new CacheService();
    cache.set('a', { x: 1 });
    cache.get('a');

    const stats = cache.getStats();

    expect(stats.entries).toHaveLength(1);
    expect(stats.entries[0]).toMatchObject({
      key: 'a',
      size: JSON.stringify({ x: 1 }).length,
      accessCount: 1,
    });
    expect(stats.entries[0].age).toBeGreaterThanOrEqual(0);
  });
});

describe('MultiLevelCache', () => {
  it('search results hit only for the same query and options', async () => {
    const cache = new MultiLevelCache();
    await cache.setSearchResults('observer', { limit: 5 }, results);

    expect(await cache.getSearchResults('observer', { limit: 5 })).toEqual(results);
    expect(await cache.getSearchResults('observer', { limit: 6 })).toBeNull();
    expect(await cache.getSearchResults('observer')).toBeNull();
  });

  it('patterns and embeddings round-trip', async () => {
    const cache = new MultiLevelCache();
    await cache.setPattern('observer', pattern);
    await cache.setEmbeddings('text', [0.1, 0.2]);

    expect(await cache.getPattern('observer')).toEqual(pattern);
    expect(await cache.getEmbeddings('text')).toEqual([0.1, 0.2]);
  });

  it('an embedding containing NaN is a miss in both caches (isCachedEmbedding)', async () => {
    const multi = new MultiLevelCache();
    const single = new CacheService();
    await multi.setEmbeddings('nan', [0.1, Number.NaN]);
    single.setEmbeddings('nan', [0.1, Number.NaN]);

    expect(await multi.getEmbeddings('nan')).toBeNull();
    expect(single.getEmbeddings('nan')).toBeNull();
  });

  it('getStats lists entries, and clear() resets every metric', async () => {
    const cache = new MultiLevelCache();
    await cache.set('a', { x: 1 });
    await cache.get('a');
    await cache.get('missing');

    const before = await cache.getStats();
    expect(before.entries).toHaveLength(1);
    expect(before.entries[0]).toMatchObject({ key: 'a', size: JSON.stringify({ x: 1 }).length });
    expect(before.hits).toBeGreaterThan(0);

    await cache.clear();
    const after = await cache.getStats();

    expect(after).toEqual({
      hits: 0,
      misses: 0,
      evictions: 0,
      size: 0,
      hitRate: 0,
      levelStats: {
        L1: { hits: 0, misses: 0, size: 0, hitRate: 0 },
        L2: { hits: 0, misses: 0, size: 0, hitRate: 0 },
        L3: { hits: 0, misses: 0, size: 0, hitRate: 0 },
      },
      entries: [],
    });
  });
});
