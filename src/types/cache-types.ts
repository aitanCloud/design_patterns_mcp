/**
 * Multi-Level Cache Types
 * Defines interfaces for L1 (memory), L2 (Redis), and L3 (persistent) cache layers
 * Based on RESEARCH.md Phase 2.2 requirements
 */

export type CacheLevel = 'L1' | 'L2' | 'L3';

export interface CacheEntry<T = unknown> {
  data: T;
  timestamp: number;
  ttl: number;
  accessCount: number;
  lastAccessed: number;
  level: CacheLevel;
}

export interface MultiLevelCacheConfig {
  l1: {
    maxSize: number;
    defaultTTL: number;
    enableMetrics: boolean;
  };
  l2: {
    enabled: boolean;
    host?: string;
    port?: number;
    keyPrefix?: string;
    defaultTTL: number;
    maxConnections?: number;
    connectionTimeout?: number;
  };
  l3: {
    enabled: boolean;
    tableName?: string;
    defaultTTL: number;
    maxSize?: number;
  };
  global: {
    defaultTTL: number;
    writeStrategy: 'write-through' | 'write-back';
    telemetryEnabled: boolean;
    compressionEnabled: boolean;
  };
}

export interface CacheMetrics {
  hits: number;
  misses: number;
  evictions: number;
  size: number;
  hitRate: number;
  levelStats: Record<
    CacheLevel,
    {
      hits: number;
      misses: number;
      size: number;
      hitRate: number;
    }
  >;
}

export interface CompressedData {
  compressed: Uint8Array;
  algorithm: 'lz4' | 'zstd' | 'none';
  originalSize: number;
  compressedSize: number;
}

export interface L2CacheStats {
  connected: boolean;
  pingMs: number;
  memoryUsage: number;
  keyCount: number;
}

export interface L3CacheStats {
  tableSize: number;
  rowCount: number;
  indexSize: number;
}

export interface MultiLevelCacheStats extends CacheMetrics {
  l2?: L2CacheStats;
  l3?: L3CacheStats;
  compressionRatio: number;
  totalLatencyMs: number;
}
