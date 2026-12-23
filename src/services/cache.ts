/**
 * Caching Service for Design Patterns MCP Server
 * Implements in-memory caching with TTL and LRU eviction
 * Supports pattern search results, embeddings, and frequently accessed data
 */

import { Pattern } from '../models/pattern.js';
import { SearchResult } from '../repositories/interfaces.js';
import { isPatternData, isTypedArray, isNumber, isObject } from '../utils/type-guards.js';

interface CacheEntry<T = unknown> {
  data: T;
  timestamp: number;
  ttl: number;
  accessCount: number;
  lastAccessed: number;
}

interface CacheConfig {
  maxSize: number;
  defaultTTL: number;
  enableMetrics: boolean;
}

interface CacheMetrics {
  hits: number;
  misses: number;
  evictions: number;
  size: number;
  hitRate: number;
}

/**
 * Helpers shared by CacheService and MultiLevelCache (SPEC §9): one key hash, one size
 * estimate, one entry snapshot and one guard per cached value kind.
 */

/** Rough size of a cached value: its JSON length, or 0 when it cannot be serialised. */
export function estimateCacheSize(data: unknown): number {
  try {
    return JSON.stringify(data).length;
  } catch {
    return 0;
  }
}

/** FNV-1a hash of a string or of an object's JSON, base36; used for cache keys. */
export function hashCacheKey(obj: unknown): string {
  const str = typeof obj === 'string' ? obj : JSON.stringify(obj);
  let hash = 2166136261; // FNV offset basis
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619); // FNV prime
  }
  return (hash >>> 0).toString(36);
}

/** Cache key for a search: the query plus a hash of its options (none = `{}`). */
export function searchResultsKey(query: string, options?: Record<string, unknown>): string {
  return `search:${query}:${hashCacheKey(options ?? {})}`;
}

/** Per-entry view returned by both caches' getStats(). */
export function snapshotCacheEntries(
  entries: Map<string, { data: unknown; timestamp: number; accessCount: number }>
): Array<{ key: string; size: number; age: number; accessCount: number }> {
  const now = Date.now();
  return Array.from(entries, ([key, entry]) => ({
    key,
    size: estimateCacheSize(entry.data),
    age: now - entry.timestamp,
    accessCount: entry.accessCount,
  }));
}

export function isCachedPattern(v: unknown): v is Pattern {
  return (
    isPatternData(v) &&
    'problem' in v &&
    typeof (v as Record<string, unknown>).problem === 'string' &&
    'solution' in v &&
    typeof (v as Record<string, unknown>).solution === 'string'
  );
}

export function isCachedSearchResults(v: unknown): v is SearchResult[] {
  return isTypedArray(
    v,
    (item): item is SearchResult =>
      isObject(item) &&
      'pattern' in item &&
      isPatternData(item.pattern) &&
      'score' in item &&
      isNumber(item.score)
  );
}

/** An embedding is an array of numbers; NaN is not a valid cached value. */
export function isCachedEmbedding(v: unknown): v is number[] {
  return isTypedArray(v, isNumber);
}

export class CacheService {
  private cache = new Map<string, CacheEntry>();
  private config: CacheConfig;
  private metrics: CacheMetrics = {
    hits: 0,
    misses: 0,
    evictions: 0,
    size: 0,
    hitRate: 0,
  };
  private setInProgress = new Set<string>();

  constructor(config: Partial<CacheConfig> = {}) {
    this.config = {
      maxSize: 1000,
      defaultTTL: 3600000, // 1 hour
      enableMetrics: true,
      ...config,
    };
  }

  /**
   * Get cached value by key
   */
  get<T = unknown>(key: string, guard?: (value: unknown) => value is T): T | null {
    const entry = this.cache.get(key);

    if (!entry) {
      this.updateMetrics(false);
      return null;
    }

    // Check if entry has expired
    if (this.isExpired(entry)) {
      this.cache.delete(key);
      this.updateMetrics(false);
      return null;
    }

    // Validate type if guard provided
    if (guard && !guard(entry.data)) {
      this.updateMetrics(false); // Treat as miss due to type mismatch
      return null;
    }

    // Update access statistics
    entry.accessCount++;
    entry.lastAccessed = Date.now();

    this.updateMetrics(true);
    return entry.data as T;
  }

  /**
   * Set cached value with optional TTL (Thread-safe with simple lock)
   */
  set<T = unknown>(key: string, data: T, ttl?: number): void {
    // Simple lock to prevent concurrent modifications to same key
    if (this.setInProgress.has(key)) {
      return; // Skip if already being set
    }

    this.setInProgress.add(key);

    try {
      const entry: CacheEntry<T> = {
        data,
        timestamp: Date.now(),
        ttl: ttl ?? this.config.defaultTTL,
        accessCount: 0,
        lastAccessed: Date.now(),
      };

      // Check if we need to evict entries (now race-condition safe)
      if (this.cache.size >= this.config.maxSize && !this.cache.has(key)) {
        this.evictLRU();
      }

      this.cache.set(key, entry);
      this.metrics.size = this.cache.size;
    } finally {
      this.setInProgress.delete(key);
    }
  }

  /**
   * Delete cached value by key
   */
  delete(key: string): boolean {
    const deleted = this.cache.delete(key);
    if (deleted) {
      this.metrics.size = this.cache.size;
    }
    return deleted;
  }

  /**
   * Clear all cached values
   */
  clear(): void {
    this.cache.clear();
    this.metrics.size = 0;
  }

  /**
   * Check if key exists and is not expired
   */
  has(key: string): boolean {
    const entry = this.cache.get(key);
    if (!entry) return false;

    if (this.isExpired(entry)) {
      this.cache.delete(key);
      return false;
    }

    return true;
  }

  /**
   * Get cache size
   */
  size(): number {
    // Clean expired entries
    this.cleanExpired();
    return this.cache.size;
  }

  /**
   * Get cache statistics
   */
  getStats(): CacheMetrics & {
    entries: Array<{
      key: string;
      size: number;
      age: number;
      accessCount: number;
    }>;
  } {
    this.cleanExpired();

    const entries = snapshotCacheEntries(this.cache);

    return {
      ...this.metrics,
      size: this.cache.size,
      hitRate: this.metrics.hits / (this.metrics.hits + this.metrics.misses) || 0,
      entries,
    };
  }

  /**
   * Clean expired entries
   */
  private cleanExpired(): void {
    const expiredKeys: string[] = [];

    for (const [key, entry] of this.cache.entries()) {
      if (this.isExpired(entry)) {
        expiredKeys.push(key);
      }
    }

    expiredKeys.forEach(key => this.cache.delete(key));
    this.metrics.size = this.cache.size;
  }

  /**
   * Check if cache entry is expired
   */
  private isExpired(entry: CacheEntry): boolean {
    return Date.now() - entry.timestamp > entry.ttl;
  }

  /**
   * Evict least recently used entry
   */
  private evictLRU(): void {
    let lruKey: string | null = null;
    let lruTime = Date.now();

    for (const [key, entry] of this.cache.entries()) {
      if (entry.lastAccessed < lruTime) {
        lruTime = entry.lastAccessed;
        lruKey = key;
      }
    }

    if (lruKey) {
      this.cache.delete(lruKey);
      this.metrics.evictions++;
    }
  }

  /**
   * Update cache metrics
   */
  private updateMetrics(hit: boolean): void {
    if (!this.config.enableMetrics) return;

    if (hit) {
      this.metrics.hits++;
    } else {
      this.metrics.misses++;
    }
  }

  /**
   * Get or set pattern (convenience method for pattern caching)
   */
  getPattern(patternId: string): Pattern | null {
    return this.get<Pattern>(`pattern:${patternId}`, isCachedPattern);
  }

  setPattern(patternId: string, pattern: Pattern, ttl?: number): void {
    this.set(`pattern:${patternId}`, pattern, ttl);
  }

  /**
   * Get or set search results (convenience method for search caching)
   */
  getSearchResults(query: string, options?: Record<string, unknown>): SearchResult[] | null {
    return this.get<SearchResult[]>(searchResultsKey(query, options), isCachedSearchResults);
  }

  setSearchResults(
    query: string,
    options: Record<string, unknown>,
    results: SearchResult[],
    ttl?: number
  ): void {
    this.set(searchResultsKey(query, options), results, ttl);
  }

  /**
   * Get or set embeddings (convenience method for embedding caching)
   */
  getEmbeddings(text: string): number[] | null {
    return this.get<number[]>(`embedding:${text}`, isCachedEmbedding);
  }

  setEmbeddings(text: string, embeddings: number[], ttl?: number): void {
    this.set(`embedding:${text}`, embeddings, ttl);
  }
}

// Deprecated singleton functions removed - use DI Container instead
// MIGRATION GUIDE:
// - Replace getCacheService() with container.get(TOKENS.CACHE_SERVICE)
// - Replace initializeCacheService() with container.registerSingleton(TOKENS.CACHE_SERVICE, ...)
// - closeCacheService() is managed by DI Container lifecycle
