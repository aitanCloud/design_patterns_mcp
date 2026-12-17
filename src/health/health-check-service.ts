/**
 * Health Check Service Implementation
 * Orchestrates all health checks and provides aggregated health status
 */

import {
  HealthService,
  HealthReport,
  HealthCheckResult,
  HealthCheckRegistry,
  HealthStatus,
  HealthUtils,
  HealthCheckConfig,
  HealthCheckSeverity,
} from './types.js';
import { HealthCheck } from './types.js';
import { toError } from '../utils/type-guards.js';

class SimpleHealthCheckRegistry implements HealthCheckRegistry {
  private checks = new Map<string, HealthCheck>();

  register(healthCheck: HealthCheck): void {
    this.checks.set(healthCheck.name, healthCheck);
  }

  unregister(name: string): void {
    this.checks.delete(name);
  }

  get(name: string): HealthCheck | undefined {
    return this.checks.get(name);
  }

  getAll(): HealthCheck[] {
    return Array.from(this.checks.values());
  }

  getByTags(tags: string[]): HealthCheck[] {
    return this.getAll().filter(check => tags.some(tag => check.tags?.includes(tag)));
  }
}

export class HealthCheckService implements HealthService {
  private registry: HealthCheckRegistry;
  private config: HealthCheckConfig;

  constructor(config: HealthCheckConfig = { enabled: true, timeout: 30000 }) {
    this.registry = new SimpleHealthCheckRegistry();
    this.config = config;
  }

  async checkAll(): Promise<HealthReport> {
    const checks = this.registry.getAll().filter(check => check.isEnabled?.() ?? true);
    return this.runChecks(checks);
  }

  async check(name: string): Promise<HealthCheckResult> {
    const check = this.registry.get(name);
    if (!check) {
      throw new Error(`Health check not found: ${name}`);
    }

    if (!(check.isEnabled?.() ?? true)) {
      return {
        name,
        status: HealthStatus.UNKNOWN,
        message: 'Health check is disabled',
        timestamp: new Date().toISOString(),
        duration: 0,
        tags: check.tags,
      };
    }

    return this.runCheck(check);
  }

  async checkByTags(tags: string[]): Promise<HealthReport> {
    const checks = this.registry.getByTags(tags).filter(check => check.isEnabled?.() ?? true);
    return this.runChecks(checks);
  }

  /**
   * Run checks in parallel and aggregate them into a report.
   */
  private async runChecks(checks: HealthCheck[]): Promise<HealthReport> {
    const startTime = Date.now();
    const results = await Promise.all(checks.map(check => this.runCheck(check)));

    return {
      overall: HealthUtils.calculateOverallStatus(results),
      timestamp: new Date().toISOString(),
      duration: Date.now() - startTime,
      checks: results,
      summary: HealthUtils.createSummary(results),
      metadata: {
        version: process.env.npm_package_version ?? '1.0.0',
        environment: process.env.NODE_ENV ?? 'development',
      },
    };
  }

  /**
   * Run one check against its timeout. Never rejects: a timeout or a thrown error
   * becomes an UNHEALTHY result carrying the error. The timer is always cleared.
   */
  private async runCheck(check: HealthCheck): Promise<HealthCheckResult> {
    const startTime = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Health check timeout: ${check.name}`)),
        check.timeout ?? this.config.timeout
      );
    });

    try {
      return await Promise.race([check.check(), timeoutPromise]);
    } catch (error) {
      return {
        name: check.name,
        status: HealthStatus.UNHEALTHY,
        message: `Health check failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
        timestamp: new Date().toISOString(),
        duration: Date.now() - startTime,
        error: toError(error),
        severity: HealthCheckSeverity.HIGH,
        tags: check.tags,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  getRegistry(): HealthCheckRegistry {
    return this.registry;
  }

  getOverallStatus(): HealthStatus {
    // Quick overall status check without running full health checks
    // This could be optimized with caching if needed
    const criticalChecks = this.registry.getByTags(['critical']);
    const enabledCriticalChecks = criticalChecks.filter(check => check.isEnabled?.() ?? true);

    if (enabledCriticalChecks.length === 0) {
      return HealthStatus.UNKNOWN;
    }

    // For now, return unknown since we don't want to run checks synchronously
    // In production, this could be cached from periodic health checks
    return HealthStatus.UNKNOWN;
  }

  // Convenience methods for registering checks
  registerHealthCheck(check: HealthCheck): void {
    this.registry.register(check);
  }

  unregisterHealthCheck(name: string): void {
    this.registry.unregister(name);
  }
}
