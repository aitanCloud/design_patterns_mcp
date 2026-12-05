/**
 * SQLite Database Manager for Design Patterns MCP Server
 * Handles database connections, transactions, and basic operations
 * Uses sql.js for pure JavaScript SQLite implementation
 */
import initSqlJs, { Database, Statement, SqlJsStatic } from 'sql.js';
import path from 'path';
import fs from 'fs';
import { logger } from './logger.js';
import { StatementPool, SqlValue } from './statement-pool.js';
import { randomBytes } from 'crypto';

// sql.js type imports are available from @types/sql.js

export interface DatabaseConfig {
  filename: string;
  options?: {
    readonly?: boolean;
    fileMustExist?: boolean;
    timeout?: number;
    verbose?: (message: string, ...additionalArgs: string[]) => void;
  };
}

// Type definitions for database operations
interface DatabaseResult {
  insertId?: number;
  changes?: number;
}

export class DatabaseManager {
  private db: Database | null = null;
  private SQL: SqlJsStatic | null = null;
  private config: DatabaseConfig;
  private statementPool: StatementPool;
  private queryMetrics = new Map<string, { count: number; totalTime: number; avgTime: number }>();

  constructor(config: DatabaseConfig) {
    this.config = config;
    this.statementPool = new StatementPool({ maxSize: 100, enableMetrics: true });
  }

  /**
   * Initialize database connection
   */
  async initialize(): Promise<void> {
    try {
      // Initialize sql.js
      this.SQL = await initSqlJs();

      // Ensure database directory exists (skip for in-memory databases)
      if (this.config.filename !== ':memory:') {
        const dbDir = path.dirname(this.config.filename);
        if (dbDir && !fs.existsSync(dbDir)) {
          fs.mkdirSync(dbDir, { recursive: true });
        }
      }

      // For in-memory databases, skip file operations
      let dbData: Uint8Array | undefined;
      if (this.config.filename !== ':memory:') {
        if (fs.existsSync(this.config.filename)) {
          dbData = new Uint8Array(fs.readFileSync(this.config.filename));
        } else if (this.config.options?.readonly || this.config.options?.fileMustExist) {
          // SPEC BR-5: never start a read-only database empty because its file is missing
          // (that surfaced later as "no such table: patterns").
          throw new Error(`Database file does not exist: ${this.config.filename}`);
        }
      }

      // Create database connection
      this.db =
        this.config.filename === ':memory:'
          ? new this.SQL.Database()
          : new this.SQL.Database(dbData);

      // Enable foreign keys
      if (this.db) {
        this.db.run('PRAGMA foreign_keys = ON');

        // Set cache size for better performance
        this.db.run('PRAGMA cache_size = 1000');
      }

      logger.info('database-manager', `Database initialized: ${this.config.filename}`);
    } catch (error) {
      logger.error(
        'database-manager',
        'Failed to initialize database',
        error instanceof Error ? error : new Error(String(error))
      );
      throw error;
    }
  }

  /**
   * Close database connection
   */
  async close(): Promise<void> {
    if (this.db) {
      try {
        // Clear statement pool FIRST to prevent memory leaks
        this.statementPool.clear();
        logger.info('database-manager', 'Statement pool cleared');

        // Export database to file before closing (writable, file-backed databases only;
        // ':memory:' is not a path and used to be written to a file named ":memory:").
        if (
          this.config.filename &&
          this.config.filename !== ':memory:' &&
          !(this.config.options?.readonly ?? false)
        ) {
          const dbDir = path.dirname(this.config.filename);
          if (!fs.existsSync(dbDir)) {
            await fs.promises.mkdir(dbDir, { recursive: true });
          }
          await this.writeFileAtomically(Buffer.from(this.db.export()));
          logger.info('database-manager', `Database exported to ${this.config.filename}`);
        }

        // Close database connection
        this.db.close();
        this.db = null;
        logger.info('database-manager', 'Database connection closed successfully');
      } catch (error) {
        logger.error(
          'database-manager',
          'Failed to close database properly',
          error instanceof Error ? error : new Error(String(error))
        );
        throw error;
      }
    }
  }

  /**
   * SPEC BR-6: write the image to a temp file in the same directory, then rename it
   * over the target (rename is atomic within a filesystem), so a failed or partial
   * write never replaces the previous database. The temp file is removed on failure.
   * The connection stays open on failure so the caller can retry close().
   * A symlinked path is resolved first, so the link survives and its target is updated,
   * and the replaced file's permission bits carry over to the new one.
   */
  private async writeFileAtomically(data: Buffer): Promise<void> {
    const target = await this.resolveWriteTarget(this.config.filename);
    const previousMode = await fs.promises.stat(target).then(
      st => st.mode & 0o7777,
      () => null // a new database: the process umask decides, as for any new file
    );
    const temp = path.join(
      path.dirname(target),
      `.${path.basename(target)}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`
    );
    try {
      // Created with the old mode so a private database is never readable in between;
      // chmod again because the umask may have narrowed it.
      // 'wx': a fresh file only, so two closes can never share one temp file.
      await fs.promises.writeFile(temp, data, { mode: previousMode ?? 0o666, flag: 'wx' });
      if (previousMode !== null) await fs.promises.chmod(temp, previousMode);
      await fs.promises.rename(temp, target);
    } catch (error) {
      await fs.promises.rm(temp, { force: true }).catch((cleanupError: unknown) => {
        logger.warn('database-manager', 'Could not remove temp database file', {
          temp,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      });
      throw error;
    }
  }

  /**
   * The real path behind `filename`. A file that does not exist yet is written as named;
   * a symlink whose target does not exist yet is followed (as writeFile would), so the
   * rename creates the target instead of replacing the link.
   */
  private async resolveWriteTarget(filename: string): Promise<string> {
    let current = filename;
    for (let hops = 0; hops < 40; hops++) {
      try {
        return await fs.promises.realpath(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        const st = await fs.promises.lstat(current).catch(() => null);
        if (!st?.isSymbolicLink()) return current;
        // Relative targets resolve from the link's real directory, as the kernel does.
        const linkDir = await fs.promises.realpath(path.dirname(current));
        current = path.resolve(linkDir, await fs.promises.readlink(current));
      }
    }
    throw new Error(`Too many symbolic links resolving ${filename}`);
  }

  /**
   * Execute a SQL query with prepared statement optimization and caching
   */
  execute(sql: string, params: readonly SqlValue[] = []): DatabaseResult {
    if (!this.db) {
      throw new Error('Database not initialized');
    }

    const startTime = Date.now();

    try {
      // Get or create prepared statement using Object Pool
      const stmt = this.statementPool.getOrCreate(sql, () => {
        if (!this.db) throw new Error('Database not initialized');
        return this.db.prepare(sql);
      });

      stmt.run([...params]);
      const executionTime = Date.now() - startTime;

      // Update query metrics
      this.updateQueryMetrics(sql, executionTime);

      // sql.js run() returns void, so we construct the result manually
      return { changes: 0 };
    } catch (error) {
      logger.error('database-manager', `Execute failed: ${sql}`, error as Error);
      throw error;
    }
  }

  /**
   * Execute a SELECT query and return all rows with prepared statement caching
   */
  query<T>(sql: string, params: readonly SqlValue[] = []): T[] {
    if (!this.db) {
      throw new Error('Database not initialized');
    }

    const startTime = Date.now();

    try {
      // Get or create prepared statement using Object Pool
      const stmt = this.statementPool.getOrCreate(sql, () => {
        if (!this.db) throw new Error('Database not initialized');
        return this.db.prepare(sql);
      });

      // Bind parameters if provided
      if (params && params.length > 0) {
        stmt.bind([...params]);
      }

      const results: T[] = [];
      while (stmt.step()) {
        results.push(stmt.getAsObject() as T);
      }

      // Reset statement for reuse
      stmt.reset();

      const executionTime = Date.now() - startTime;
      this.updateQueryMetrics(sql, executionTime);

      return results;
    } catch (error) {
      logger.error(
        'database-manager',
        `Query failed: ${sql}`,
        error instanceof Error ? error : new Error(String(error))
      );
      throw error;
    }
  }

  /**
   * Execute a SELECT query and return first row with prepared statement caching
   */
  queryOne<T>(sql: string, params: readonly SqlValue[] = []): T | null {
    if (!this.db) {
      throw new Error('Database not initialized');
    }

    const startTime = Date.now();

    try {
      // Get or create prepared statement using Object Pool
      const stmt = this.statementPool.getOrCreate(sql, () => {
        if (!this.db) throw new Error('Database not initialized');
        return this.db.prepare(sql);
      });

      // Bind parameters if provided
      if (params && params.length > 0) {
        stmt.bind([...params]);
      }

      const result = stmt.step() ? (stmt.getAsObject() as T) : null;

      // Reset statement for reuse
      stmt.reset();

      const executionTime = Date.now() - startTime;
      this.updateQueryMetrics(sql, executionTime);

      return result;
    } catch (error) {
      logger.error(
        'database-manager',
        `Query failed: ${sql}`,
        error instanceof Error ? error : new Error(String(error))
      );
      throw error;
    }
  }

  /**
   * Execute multiple SQL statements in a transaction (with retry logic)
   * Retries on transient errors (SQLITE_BUSY, SQLITE_LOCKED)
   */
  transaction<T>(callback: () => T, maxRetries: number = 3, retryDelay: number = 100): T {
    if (!this.db) {
      throw new Error('Database not initialized');
    }

    let lastError: Error | null = null;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        this.db.run('BEGIN TRANSACTION');
        const result = callback();
        this.db.run('COMMIT');
        return result;
      } catch (error) {
        this.db.run('ROLLBACK');

        const errorMsg = error instanceof Error ? error.message : String(error);
        const isTransient =
          errorMsg.includes('BUSY') ||
          errorMsg.includes('LOCKED') ||
          errorMsg.includes('database is locked');

        if (isTransient && attempt < maxRetries - 1) {
          // Transient error - wait and retry with exponential backoff
          const waitTime = retryDelay * Math.pow(2, attempt);
          logger.warn(
            'database-manager',
            `Transaction failed (attempt ${attempt + 1}/${maxRetries}), retrying in ${waitTime}ms...`
          );

          // Synchronous sleep for retry delay
          const start = Date.now();
          while (Date.now() - start < waitTime) {
            // Busy wait (not ideal but works for small delays)
          }

          lastError = error instanceof Error ? error : new Error(String(error));
          continue;
        }

        // Non-transient error or max retries exceeded
        throw error;
      }
    }

    throw lastError ?? new Error('Transaction failed after all retries');
  }

  /**
   * Optimize database for better query performance
   */
  optimize(): void {
    if (!this.db) {
      throw new Error('Database not initialized');
    }

    try {
      // Run ANALYZE to update query planner statistics
      this.db.run('ANALYZE');

      // Run REINDEX to rebuild indexes
      this.db.run('REINDEX');

      // Vacuum to reclaim space and optimize storage
      this.db.run('VACUUM');

      logger.info('database-manager', 'Database optimized');
    } catch (error) {
      logger.error(
        'database-manager',
        'Database optimization failed',
        error instanceof Error ? error : new Error(String(error))
      );
      throw error;
    }
  }

  /**
   * Get database statistics
   */
  getStats(): DatabaseStats {
    if (!this.db) {
      return {
        filename: this.config.filename,
        pageCount: 0,
        pageSize: 0,
        databaseSize: 0,
        cacheSize: 0,
        journalMode: 'UNKNOWN',
        tableCount: 0,
        indexCount: 0,
        tables: [],
        indexes: [],
        error: 'Database not initialized',
      };
    }

    try {
      // Get basic database info
      const pageCountResult = this.db.exec('PRAGMA page_count');
      const pageSizeResult = this.db.exec('PRAGMA page_size');
      const pageCount = (pageCountResult[0]?.values[0]?.[0] as number) ?? 0;
      const pageSize = (pageSizeResult[0]?.values[0]?.[0] as number) ?? 4096;
      const databaseSize = pageCount * pageSize;

      // Get table count
      const tables = this.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
      );
      const tableCount = tables.length;

      // Get index count
      const indexes = this.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'"
      );
      const indexCount = indexes.length;

      return {
        filename: this.config.filename,
        pageCount,
        pageSize,
        databaseSize,
        cacheSize: 0,
        journalMode: 'MEMORY', // sql.js default
        tableCount,
        indexCount,
        tables: tables.map(t => t.name),
        indexes: indexes.map(i => i.name),
      };
    } catch (error) {
      return {
        filename: this.config.filename,
        pageCount: 0,
        pageSize: 0,
        databaseSize: 0,
        cacheSize: 0,
        journalMode: 'UNKNOWN',
        tableCount: 0,
        indexCount: 0,
        tables: [],
        indexes: [],
        error: `Failed to get stats: ${String(error)}`,
      };
    }
  }

  healthCheck(): HealthCheckResult {
    if (!this.db) {
      return {
        healthy: false,
        error: 'Database not initialized',
        lastCheck: new Date(),
      };
    }

    try {
      // Simple query to test connectivity
      this.queryOne('SELECT 1 as test');
      const stats = this.getStats();

      return {
        healthy: true,
        stats,
        lastCheck: new Date(),
      };
    } catch (error) {
      return {
        healthy: false,
        error: error instanceof Error ? error.message : 'Unknown error',
        lastCheck: new Date(),
      };
    }
  }

  /**
   * Get the underlying database instance (use with caution)
   */
  getDatabase(): Database {
    if (!this.db) {
      throw new Error('Database not initialized');
    }
    return this.db;
  }

  /**
   * Update query performance metrics
   */
  private updateQueryMetrics(sql: string, executionTime: number): void {
    const metrics = this.queryMetrics.get(sql) ?? { count: 0, totalTime: 0, avgTime: 0 };
    metrics.count++;
    metrics.totalTime += executionTime;
    metrics.avgTime = metrics.totalTime / metrics.count;
    this.queryMetrics.set(sql, metrics);
  }

  /**
   * Get query performance metrics
   */
  getQueryMetrics(): Array<{
    sql: string;
    metrics: { count: number; totalTime: number; avgTime: number };
  }> {
    return Array.from(this.queryMetrics.entries()).map(([sql, metrics]) => ({
      sql,
      metrics,
    }));
  }

  /**
   * Clear prepared statement cache
   */
  clearPreparedStatements(): void {
    this.statementPool.clear();
  }

  /**
   * Get statement pool metrics
   */
  getPoolMetrics() {
    return this.statementPool.getMetrics();
  }

  /**
   * Alias methods for compatibility with sqlite3-style API
   */
  get<T>(sql: string, params: readonly SqlValue[] = []): T | undefined {
    return this.queryOne<T>(sql, params) ?? undefined;
  }

  all<T>(sql: string, params: readonly SqlValue[] = []): T[] {
    return this.query<T>(sql, params);
  }

  run(sql: string, params: readonly SqlValue[] = []): DatabaseResult {
    return this.execute(sql, params);
  }

  prepare(sql: string): Statement {
    if (!this.db) {
      throw new Error('Database not initialized');
    }
    return this.db.prepare(sql);
  }

  /**
   * Execute DDL statements (CREATE, ALTER, DROP) directly without prepared statements
   * DDL statements cannot be prepared and reused like DML statements
   */
  execDDL(sql: string): void {
    if (!this.db) {
      throw new Error('Database not initialized');
    }

    const startTime = Date.now();

    try {
      // Execute DDL directly - split into individual statements
      const statements = sql
        .split(';')
        .map(s => s.trim())
        .filter(s => s.length > 0);

      for (const statement of statements) {
        if (statement.length > 0) {
          this.db.exec(statement);
        }
      }

      const executionTime = Date.now() - startTime;
      this.updateQueryMetrics(sql, executionTime);
    } catch (error) {
      logger.error(
        'database-manager',
        `DDL execution failed: ${sql}`,
        error instanceof Error ? error : new Error(String(error))
      );
      throw error;
    }
  }
}

interface DatabaseStats {
  filename: string;
  pageCount: number;
  pageSize: number;
  databaseSize: number;
  cacheSize: number;
  journalMode: string;
  tableCount: number;
  indexCount: number;
  tables: string[];
  indexes: string[];
  error?: string;
}

interface HealthCheckResult {
  healthy: boolean;
  error?: string;
  stats?: DatabaseStats;
  lastCheck: Date;
}

/**
 * Singleton pattern consolidated - use DI Container instead
 * These functions are deprecated and kept for backward compatibility
 * @deprecated Use DI Container with TOKENS.DATABASE_MANAGER instead
 */
let databaseManager: DatabaseManager | null = null;

/**
 * @deprecated Use container.get(TOKENS.DATABASE_MANAGER) instead
 */
export function getDatabaseManager(): DatabaseManager {
  if (!databaseManager) {
    throw new Error('Database manager not initialized. Call initializeDatabaseManager() first.');
  }
  return databaseManager;
}

/**
 * @deprecated Use container.registerSingleton(TOKENS.DATABASE_MANAGER, ...) instead
 */
export async function initializeDatabaseManager(config: DatabaseConfig): Promise<DatabaseManager> {
  if (databaseManager) {
    await databaseManager.close();
  }

  // Retry pattern for database corruption recovery
  let retryCount = 0;
  const maxRetries = 3;

  while (retryCount < maxRetries) {
    try {
      databaseManager = new DatabaseManager(config);
      await databaseManager.initialize();
      break; // Success, exit retry loop
    } catch (error) {
      retryCount++;
      if (databaseManager) {
        try {
          await databaseManager.close();
        } catch (closeError) {
          // Not fatal: the connection is discarded and recreated on the next attempt.
          logger.warn('database-manager', 'Closing a failed connection before retry failed', {
            error: closeError instanceof Error ? closeError.message : String(closeError),
          });
        }
        databaseManager = null;
      }

      if (retryCount >= maxRetries) {
        throw error; // Max retries reached, rethrow
      }

      // Wait before retry (exponential backoff)
      await new Promise(resolve => setTimeout(resolve, Math.pow(2, retryCount) * 100));
    }
  }

  if (!databaseManager) {
    throw new Error('Failed to initialize database manager after all retries');
  }
  return databaseManager;
}

/**
 * @deprecated Managed by DI Container lifecycle
 */
export async function closeDatabaseManager(): Promise<void> {
  if (databaseManager) {
    await databaseManager.close();
    databaseManager = null;
  }
}
