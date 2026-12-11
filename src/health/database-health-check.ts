/**
 * Database Health Check Implementation
 * Monitors database connectivity, performance, and basic operations
 */

import {
  HealthCheck,
  HealthCheckResult,
  HealthStatus,
  HealthUtils,
  HealthCheckSeverity,
} from './types.js';
import { DatabaseManager } from '../services/database-manager.js';
import { logger } from '../services/logger.js';

interface ConnectivityTestResult {
  test_value: number;
  version: string;
}

interface PerformanceTestResult {
  count: number;
}

interface PerformanceProbeResult {
  duration: number;
  queryCount: number;
  failedQueries: Array<{ query: string; error: string }>;
  message: string;
}

/** One COUNT per core table of the schema (migrations 001/002). */
const PERFORMANCE_PROBE_QUERIES = [
  'SELECT COUNT(*) AS count FROM patterns',
  'SELECT COUNT(*) AS count FROM pattern_relationships',
  'SELECT COUNT(*) AS count FROM pattern_embeddings',
] as const;

export class DatabaseHealthCheck implements HealthCheck {
  name = 'database';
  description = 'Database connectivity and performance health check';
  tags = ['database', 'storage', 'critical'];
  timeout = 5000; // 5 seconds

  constructor(private db: DatabaseManager) {}

  async check(): Promise<HealthCheckResult> {
    const startTime = Date.now();

    try {
      const connectivityResult = await this.testConnectivity();
      const duration = Date.now() - startTime;

      if (!connectivityResult.success) {
        return HealthUtils.createResult(
          this.name,
          HealthStatus.UNHEALTHY,
          connectivityResult.message,
          duration,
          { error: connectivityResult.error },
          connectivityResult.error,
          HealthCheckSeverity.CRITICAL,
          this.tags
        );
      }

      const performanceResult = this.testPerformance();

      let overallStatus = HealthStatus.HEALTHY;
      let message = 'Database is healthy and responsive';
      let severity = HealthCheckSeverity.LOW;

      if (performanceResult.failedQueries.length > 0) {
        overallStatus = HealthStatus.DEGRADED;
        message =
          `Database is responsive but ${performanceResult.failedQueries.length} of ` +
          `${PERFORMANCE_PROBE_QUERIES.length} probe queries failed: ` +
          performanceResult.failedQueries.map(f => f.error).join('; ');
        severity = HealthCheckSeverity.MEDIUM;
      } else if (performanceResult.duration > 1000) {
        overallStatus = HealthStatus.DEGRADED;
        message = `Database is responsive but slow (${performanceResult.duration}ms)`;
        severity = HealthCheckSeverity.MEDIUM;
      }

      return HealthUtils.createResult(
        this.name,
        overallStatus,
        message,
        duration,
        {
          connectivity: connectivityResult,
          performance: performanceResult,
          totalDuration: duration,
        },
        undefined,
        severity,
        this.tags
      );
    } catch (error) {
      const duration = Date.now() - startTime;
      return HealthUtils.createResult(
        this.name,
        HealthStatus.UNHEALTHY,
        `Database health check failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
        duration,
        { error: error instanceof Error ? error.message : String(error) },
        error instanceof Error ? error : new Error(String(error)),
        HealthCheckSeverity.CRITICAL,
        this.tags
      );
    }
  }

  private testConnectivity(): Promise<{ success: boolean; message: string; error?: Error }> {
    try {
      const result = this.db.queryOne<ConnectivityTestResult>(
        'SELECT 1 as test_value, sqlite_version() as version'
      );

      if (!result) {
        return Promise.resolve({
          success: false,
          message: 'Database query returned no result',
        });
      }

      if (result.test_value !== 1) {
        return Promise.resolve({
          success: false,
          message: `Unexpected test value: ${result.test_value}`,
        });
      }

      return Promise.resolve({
        success: true,
        message: `Database connected successfully (SQLite ${result.version})`,
      });
    } catch (error) {
      return Promise.resolve({
        success: false,
        message: `Database connectivity test failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
        error: error instanceof Error ? error : new Error(String(error)),
      });
    }
  }

  /**
   * Time one COUNT query per core table (SPEC FR-5). Only queries that succeed are timed; a
   * failed one is listed in `failedQueries` and logged, never given a made-up duration.
   */
  private testPerformance(): PerformanceProbeResult {
    const durations: number[] = [];
    const failedQueries: Array<{ query: string; error: string }> = [];

    for (const query of PERFORMANCE_PROBE_QUERIES) {
      const startTime = Date.now();
      try {
        this.db.queryOne<PerformanceTestResult>(query);
        durations.push(Date.now() - startTime);
      } catch (error) {
        const cause = error instanceof Error ? error : new Error(String(error));
        failedQueries.push({ query, error: cause.message });
        logger.warn('database-health-check', `Probe query failed: ${query}`, cause);
      }
    }

    const avgDuration =
      durations.length > 0 ? durations.reduce((a, b) => a + b, 0) / durations.length : 0;

    return {
      duration: Math.round(avgDuration),
      queryCount: durations.length,
      failedQueries,
      message: `Average query time: ${Math.round(avgDuration)}ms over ${durations.length} queries`,
    };
  }

  isEnabled(): boolean {
    return true;
  }
}
