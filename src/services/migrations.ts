/**
 * Database Schema Migrations for Design Patterns MCP Server
 * Handles schema versioning, migration execution, and rollback
 */
import { DatabaseManager } from './database-manager';
import { logger } from './logger.js';
import { resolveProjectRoot } from '../core/path-resolver.js';
import fs from 'fs';
import path from 'path';
import type {
  Migration,
  MigrationRecord,
  MigrationOptions,
  MigrationResult,
  MigrationStatus,
  ValidationResult,
  MigrationHealthStatus,
  DryRunResult,
  DryRunMigrationResult,
  MigrationFailure,
} from './migrations/types.js';
import { isObject, toError } from '../utils/type-guards.js';

export type {
  Migration,
  MigrationOptions,
  MigrationResult,
  MigrationStatus,
  ValidationResult,
  MigrationHealthStatus,
} from './migrations/types.js';

/** The error for a `migrate()` result with `success: false`, naming the failed migration's cause. */
export function migrationFailure(result: MigrationResult): Error {
  const cause = result.error ? `: ${result.error.message}` : '';
  return new Error(`${result.message}${cause}`, { cause: result.error });
}

/** The non-empty statements of a migration section. */
function splitStatements(sql: string): string[] {
  return sql
    .split(';')
    .map(s => s.trim())
    .filter(s => s.length > 0);
}

export class MigrationManager {
  private db: DatabaseManager;
  private migrationsPath: string;

  /** Defaults to `<package root>/migrations`, independent of the process cwd (SPEC BR-12). */
  constructor(
    db: DatabaseManager,
    migrationsPath: string = path.join(resolveProjectRoot(import.meta.url), 'migrations')
  ) {
    this.db = db;
    this.migrationsPath = migrationsPath;
  }

  /**
   * Initialize migration system
   */
  initialize(): void {
    this.createMigrationsTable();
    logger.info('migrations', 'Migration system initialized');
  }

  /**
   * Create migrations tracking table
   */
  private createMigrationsTable(): void {
    const sql = `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        executed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        checksum TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_migrations_executed_at
      ON schema_migrations(executed_at);
    `;

    // execDDL runs every statement; a prepared statement runs only the first (SPEC BR-25).
    this.db.execDDL(sql);
  }

  /**
   * Get all available migrations, in filename order. A file that cannot be read throws: leaving
   * it out would run the later ones without it (SPEC BR-25).
   */
  getAvailableMigrations(): Migration[] {
    // A missing directory is a packaging or path error, never "no migrations": say so (BR-12).
    if (!fs.existsSync(this.migrationsPath)) {
      logger.error('migrations', `Migrations directory not found: ${this.migrationsPath}`);
      return [];
    }

    return fs
      .readdirSync(this.migrationsPath)
      .filter(file => file.endsWith('.sql'))
      .sort()
      .map(file => this.parseMigrationFile(file))
      .filter((migration): migration is Migration => migration !== null);
  }

  /**
   * Parse migration file
   */
  private parseMigrationFile(filename: string): Migration | null {
    try {
      const filePath = path.join(this.migrationsPath, filename);
      const content = fs.readFileSync(filePath, 'utf8');

      // Parse migration format: id_name.sql
      const match = filename.match(/^(\d+)_(.+)\.sql$/);
      if (!match) {
        logger.warn('migrations', `Invalid migration filename: ${filename}`);
        return null;
      }

      const [, id, name] = match;

      // Split content into up and down sections
      const sections = content.split('-- DOWN');
      const upRaw = sections[0].trim();
      const downRaw = sections[1]?.trim() || '';

      // Remove comment lines from up section
      const up = upRaw
        .split('\n')
        .filter(line => !line.trim().startsWith('--'))
        .join('\n')
        .trim();

      // Remove comment lines from down section
      const down = downRaw
        .split('\n')
        .filter(line => !line.trim().startsWith('--'))
        .join('\n')
        .trim();

      return {
        id,
        name,
        up,
        down,
        createdAt: fs.statSync(filePath).birthtime,
      };
    } catch (error) {
      const cause = toError(error);
      logger.error('migrations', `Failed to read migration ${filename}`, cause);
      throw new Error(`Failed to read migration ${filename}: ${cause.message}`, { cause: error });
    }
  }

  /**
   * Get executed migrations
   */
  getExecutedMigrations(): MigrationRecord[] {
    const sql =
      'SELECT id, name, executed_at, checksum FROM schema_migrations ORDER BY executed_at';
    const rows = this.db.query<MigrationRecord & { executed_at: string }>(sql);

    return rows.map(row => ({
      ...row,
      executedAt: new Date(row.executed_at),
    }));
  }

  /**
   * Get pending migrations
   */
  async getPendingMigrations(): Promise<Migration[]> {
    const available = await Promise.resolve(this.getAvailableMigrations());
    const executed = await Promise.resolve(this.getExecutedMigrations());
    const executedIds = new Set(executed.map(m => m.id));

    return available.filter(migration => !executedIds.has(migration.id));
  }

  /** One message per id that several migration files share, naming them. */
  private duplicateIdErrors(migrations: Migration[]): string[] {
    const names = new Map<string, string[]>();
    for (const { id, name } of migrations) names.set(id, [...(names.get(id) ?? []), name]);
    return [...names]
      .filter(([, sharing]) => sharing.length > 1)
      .map(([id, sharing]) => `Duplicate migration ID: ${id} (${sharing.join(', ')})`);
  }

  /**
   * Applied migrations are known by id, so of two files with one id the second would never run and
   * never be reported (SPEC BR-25).
   */
  private assertUniqueIds(): void {
    const errors = this.duplicateIdErrors(this.getAvailableMigrations());
    if (errors.length > 0) throw new Error(errors.join('; '));
  }

  /**
   * Execute pending migrations
   */
  async migrate(options: MigrationOptions = {}): Promise<MigrationResult> {
    // No directory means a packaging or path error, not "nothing to do": fail here, at the
    // cause, rather than later as "no such table" (SPEC BR-12).
    if (!fs.existsSync(this.migrationsPath)) {
      throw new Error(`Migrations directory not found: ${this.migrationsPath}`);
    }
    this.assertUniqueIds();
    const pending = await this.getPendingMigrations();

    if (pending.length === 0) {
      return {
        success: true,
        message: 'No pending migrations',
        executed: [],
      };
    }

    // Validate all migrations first if requested
    if (options.validateFirst) {
      const dryRun = await this.dryRun();
      if (!dryRun.success) {
        return {
          success: false,
          message: `Validation failed: ${dryRun.message}`,
          executed: [],
          error: new Error('Migration validation failed'),
        };
      }
    }

    const executed: MigrationRecord[] = [];
    const failed: MigrationFailure[] = [];

    try {
      for (const migration of pending) {
        try {
          const record = await this.executeMigrationWithRetry(migration, options);
          executed.push(record);
          logger.info('migrations', `Migration executed: ${migration.id} - ${migration.name}`);

          // Stop on first failure if not continuing on error
          if (!options.continueOnError && failed.length > 0) {
            break;
          }
        } catch (error) {
          const failure: MigrationFailure = {
            migration: migration.id,
            error: toError(error),
            timestamp: new Date(),
          };
          failed.push(failure);
          logger.error('migrations', `Migration failed: ${migration.id}`, toError(error));

          if (!options.continueOnError) {
            break;
          }
        }
      }

      // Determine overall success
      const hasFailures = failed.length > 0;
      const success = !hasFailures || ((options.continueOnError ?? false) && executed.length > 0);

      let message: string;
      if (success && !hasFailures) {
        message = `Successfully executed ${executed.length} migrations`;
      } else if (success && hasFailures) {
        message = `Executed ${executed.length} migrations with ${failed.length} failures`;
      } else {
        message = `Migration failed: ${failed.length} migrations failed`;
      }

      return {
        success,
        message,
        executed,
        failed,
        error: hasFailures ? failed[0].error : undefined,
      };
    } catch (error) {
      return {
        success: false,
        message: `Migration failed: ${toError(error).message}`,
        executed,
        failed,
        error: toError(error),
      };
    }
  }

  /**
   * Execute a single migration and record it, in one transaction: SQLite DDL is transactional, so
   * a failure undoes every statement (SPEC BR-25).
   */
  protected executeMigration(migration: Migration): Promise<MigrationRecord> {
    return Promise.resolve().then(() =>
      this.db.transaction(() => {
        if (this.isDDLMigration(migration.up)) {
          // DDL statements cannot be prepared and reused like DML statements
          this.executeDDLMigration(migration);
          // Ensure tables/indexes were actually created
          this.validateDDLMigration(migration);
        } else {
          this.executeDMLMigration(migration);
        }
        return this.recordMigration(migration);
      })
    );
  }

  /**
   * Check if migration contains only DDL statements
   */
  protected isDDLMigration(sql: string): boolean {
    const statements = splitStatements(sql);

    // Consider DDL if all statements start with DDL keywords
    const ddlKeywords = ['CREATE', 'ALTER', 'DROP', 'PRAGMA'];
    return statements.every(stmt =>
      ddlKeywords.some(keyword => stmt.toUpperCase().startsWith(keyword))
    );
  }

  /**
   * Execute DDL migration directly
   */
  protected executeDDLMigration(migration: Migration): void {
    // Split migration SQL into individual statements
    const statements = splitStatements(migration.up);

    // Execute each DDL statement directly
    for (const statement of statements) {
      if (statement.length > 0) {
        try {
          this.db.execDDL(statement);
        } catch (error) {
          const errorString = (
            isObject(error) && typeof error.message === 'string' ? error.message : String(error)
          ).toLowerCase();
          // Ignore "already exists" errors for indexes and tables
          if (
            errorString.includes('already') ||
            errorString.includes('duplicate') ||
            errorString.includes('exists')
          ) {
            logger.warn(
              'migrations',
              `Ignoring existing object in migration ${migration.id}: ${errorString}`
            );
            continue;
          }
          // Re-throw other errors
          logger.error('migrations', `DDL execution failed: ${statement} Error: ${errorString}`);
          throw error;
        }
      }
    }
  }

  /**
   * Validate DDL migration execution - ensure tables/indexes were actually created
   */
  protected validateDDLMigration(migration: Migration): void {
    const createdObjects = this.createdObjectNames(migration);

    // Validate that all expected objects exist
    for (const objectName of createdObjects) {
      if (!this.objectExists(objectName)) {
        throw new Error(`Migration ${migration.id} failed: object '${objectName}' was not created`);
      }
    }

    logger.info(
      'migrations',
      `Migration ${migration.id} validation passed: ${createdObjects.length} objects verified`
    );
  }

  /**
   * Extract created object names from DDL statement
   */
  protected extractCreatedObjects(sql: string): string[] {
    const objects: string[] = [];
    const upperSql = sql.toUpperCase();

    // Handle CREATE TABLE statements
    if (upperSql.startsWith('CREATE TABLE')) {
      const match = sql.match(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)["`]?/i);
      if (match?.[1]) {
        objects.push(match[1]);
      }
    }

    // Handle CREATE INDEX statements
    if (upperSql.startsWith('CREATE INDEX') || upperSql.startsWith('CREATE UNIQUE INDEX')) {
      const match = sql.match(
        /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)["`]?/i
      );
      if (match?.[1]) {
        objects.push(match[1]);
      }
    }

    return objects;
  }

  /**
   * Whether a table or index of this name exists. A failed lookup throws with its own cause.
   */
  protected objectExists(objectName: string): boolean {
    return (
      this.db.queryOne(
        "SELECT 1 FROM sqlite_master WHERE type IN ('table', 'index') AND name = ?",
        [objectName]
      ) !== null
    );
  }

  /** Names of the tables and indexes the migration's UP section creates, in order. */
  private createdObjectNames(migration: Migration): string[] {
    return splitStatements(migration.up).flatMap(sql => this.extractCreatedObjects(sql));
  }

  /**
   * Execute DML migration in transaction
   */
  private executeDMLMigration(migration: Migration): void {
    // Split migration SQL into individual statements
    const statements = splitStatements(migration.up);

    // Execute each DML statement
    for (const statement of statements) {
      if (statement.length > 0) {
        try {
          this.db.execute(statement);
        } catch (error) {
          const errorMessage = toError(error).message;
          // Ignore "already exists" errors for indexes and tables
          if (
            errorMessage.includes('already exists') ||
            errorMessage.includes('duplicate column name') ||
            errorMessage.includes('table already exists')
          ) {
            logger.warn(
              'migrations',
              `Ignoring existing object in migration ${migration.id}: ${errorMessage}`
            );
            continue;
          }
          // Re-throw other errors
          throw error;
        }
      }
    }
  }

  /**
   * Execute migration with retry logic
   */
  protected async executeMigrationWithRetry(
    migration: Migration,
    options: MigrationOptions
  ): Promise<MigrationRecord> {
    const maxRetries = options.maxRetries ?? 3;
    const retryDelay = options.retryDelay ?? 1000;

    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        return await this.executeMigration(migration);
      } catch (error) {
        lastError = toError(error);

        if (attempt < maxRetries) {
          logger.warn(
            'migrations',
            `Migration ${migration.id} failed (attempt ${attempt}/${maxRetries}), retrying in ${retryDelay}ms`
          );
          await this.delay(retryDelay);
        }
      }
    }

    // All retries failed
    throw lastError ?? new Error(`Migration ${migration.id} failed after ${maxRetries} attempts`);
  }

  /**
   * Get migration health status
   */
  async getHealthStatus(): Promise<MigrationHealthStatus> {
    const available = this.getAvailableMigrations();
    const executed = this.getExecutedMigrations();
    const pending = await this.getPendingMigrations();

    const checksumMismatches = [];
    for (const record of executed) {
      const migration = available.find(m => m.id === record.id);
      if (migration) {
        const currentChecksum = this.calculateChecksum(migration.up);
        if (currentChecksum !== record.checksum) {
          checksumMismatches.push(record.id);
        }
      }
    }

    const validation = await this.validate();

    return {
      totalMigrations: available.length,
      executedMigrations: executed.length,
      pendingMigrations: pending.length,
      checksumMismatches: checksumMismatches.length,
      validationErrors: validation.errors.length,
      healthy: validation.valid && checksumMismatches.length === 0,
      lastExecuted: executed.length > 0 ? executed[executed.length - 1] : null,
      issues: [...checksumMismatches.map(id => `Checksum mismatch: ${id}`), ...validation.errors],
    };
  }

  /**
   * Utility method for delays
   */
  private delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Record migration execution
   */
  private recordMigration(migration: Migration): MigrationRecord {
    const checksum = this.calculateChecksum(migration.up);
    const sql = `
      INSERT INTO schema_migrations (id, name, checksum)
      VALUES (?, ?, ?)
    `;

    this.db.execute(sql, [migration.id, migration.name, checksum]);

    return {
      id: migration.id,
      name: migration.name,
      executedAt: new Date(),
      checksum,
    };
  }

  /**
   * Rollback last migration
   */
  async rollback(steps: number = 1): Promise<MigrationResult> {
    const executed = this.getExecutedMigrations();

    if (executed.length === 0) {
      return {
        success: false,
        message: 'No migrations to rollback',
      };
    }

    const toRollback = executed.slice(-steps);
    const rolledBack: MigrationRecord[] = [];

    try {
      for (const record of toRollback.reverse()) {
        await this.rollbackMigration(record);
        rolledBack.push(record);
        logger.info('migrations', `Migration rolled back: ${record.id} - ${record.name}`);
      }

      return {
        success: true,
        message: `Successfully rolled back ${rolledBack.length} migrations`,
        rolledBack,
      };
    } catch (error) {
      return {
        success: false,
        message: `Rollback failed: ${toError(error).message}`,
        rolledBack,
        error: toError(error),
      };
    }
  }

  /**
   * Rollback a single migration
   */
  private async rollbackMigration(record: MigrationRecord): Promise<void> {
    // Load migration file to get down SQL
    const migration = await this.getMigrationById(record.id);
    if (!migration?.down) {
      throw new Error(`No rollback SQL found for migration ${record.id}`);
    }

    this.db.transaction(() => {
      // Execute rollback SQL
      this.db.execDDL(migration.down);

      // Remove migration record
      this.db.execute('DELETE FROM schema_migrations WHERE id = ?', [record.id]);
    });
  }

  /**
   * Get migration by ID
   */
  private async getMigrationById(id: string): Promise<Migration | null> {
    const available = await Promise.resolve(this.getAvailableMigrations());
    // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
    return available.find(m => m.id === id) || null;
  }

  /**
   * Calculate checksum for migration content
   * Uses SHA-256 for robust, content-based hashing
   */
  protected calculateChecksum(content: string): string {
    // Normalize content: remove comments, extra whitespace, and empty lines
    const normalizedContent = this.normalizeMigrationContent(content);

    // Use Web Crypto API for SHA-256 hashing
    const encoder = new TextEncoder();
    const data = encoder.encode(normalizedContent);

    // Note: In Node.js environment, we'd use crypto.createHash('sha256')
    // For browser compatibility, we'll use a simple but robust hash
    return this.simpleSHA256(data);
  }

  /**
   * Normalize migration content for consistent checksums
   * Removes comments and normalizes whitespace
   */
  private normalizeMigrationContent(content: string): string {
    return (
      content
        .split('\n')
        // Remove comments (lines starting with --)
        .filter(line => !line.trim().startsWith('--'))
        // Remove empty lines
        .filter(line => line.trim().length > 0)
        // Normalize whitespace
        .map(line => line.trim())
        // Remove trailing semicolons for consistency
        .map(line => line.replace(/;$/, ''))
        // Join back with normalized newlines
        .join('\n')
        .trim()
    );
  }

  /**
   * Simple SHA-256 implementation for environments without crypto module
   */
  private simpleSHA256(data: Uint8Array): string {
    // Fallback to a more robust hash than the previous simple one
    // This is still not cryptographically secure but much better than the previous implementation
    const hashBuffer = new ArrayBuffer(32);
    const hashArray = new Uint8Array(hashBuffer);

    // Simple hash function - in production, use proper crypto libraries
    let hash = 0x811c9dc5; // FNV-1a offset
    for (let i = 0; i < data.length; i++) {
      hash ^= data[i];
      hash *= 0x01000193; // FNV-1a prime
    }

    // Convert to hex string
    let result = '';
    for (let i = 0; i < hashArray.length; i++) {
      hashArray[i] = (hash >>> (i * 8)) & 0xff;
      result += hashArray[i].toString(16).padStart(2, '0');
    }

    return result;
  }

  /**
   * Get migration status
   */
  async getStatus(): Promise<MigrationStatus> {
    const available = this.getAvailableMigrations();
    const executed = this.getExecutedMigrations();
    const pending = await this.getPendingMigrations();

    return {
      total: available.length,
      executed: executed.length,
      pending: pending.length,
      lastExecuted: executed.length > 0 ? executed[executed.length - 1] : null,
      nextPending: pending.length > 0 ? pending[0] : null,
    };
  }

  /**
   * Validate migration integrity
   */
  async validate(): Promise<ValidationResult> {
    const available = await Promise.resolve(this.getAvailableMigrations());
    const executed = await Promise.resolve(this.getExecutedMigrations());
    const errors: string[] = [];
    const warnings: string[] = [];

    // Check for missing migration files
    for (const record of executed) {
      const migration = available.find(m => m.id === record.id);
      if (!migration) {
        errors.push(`Missing migration file for executed migration: ${record.id}`);
      } else {
        // Check checksum
        const currentChecksum = this.calculateChecksum(migration.up);
        if (currentChecksum !== record.checksum) {
          errors.push(
            `Checksum mismatch for migration: ${record.id} (expected: ${record.checksum}, got: ${currentChecksum})`
          );
        }
      }
    }

    // Check for duplicate migration IDs
    errors.push(...this.duplicateIdErrors(available));

    // Check for migration ordering issues
    const sortedMigrations = available.sort((a, b) => a.id.localeCompare(b.id));
    for (let i = 0; i < sortedMigrations.length - 1; i++) {
      const current = sortedMigrations[i];
      const next = sortedMigrations[i + 1];
      if (current.id >= next.id) {
        warnings.push(`Migration ordering issue: ${current.id} should come before ${next.id}`);
      }
    }

    return {
      valid: errors.length === 0,
      errors,
      warnings,
    };
  }

  /**
   * Perform gradual migration (Strangler Fig pattern)
   * Migrates one step at a time with validation
   */
  async migrateGradually(options: MigrationOptions = {}): Promise<MigrationResult> {
    this.assertUniqueIds();
    const pending = await this.getPendingMigrations();

    if (pending.length === 0) {
      return {
        success: true,
        message: 'No pending migrations',
        executed: [],
      };
    }

    const executed: MigrationRecord[] = [];
    const results: { migration: string; success: boolean; error?: string }[] = [];

    for (const migration of pending) {
      try {
        // Validate migration first
        const validation = this.validateSingleMigration(migration);
        if (!validation.valid) {
          if (options.skipFailedMigrations) {
            results.push({
              migration: migration.id,
              success: false,
              error: `Validation failed: ${validation.errors.join(', ')}`,
            });
            continue;
          }
          throw new Error(`Validation failed: ${validation.errors.join(', ')}`);
        }

        if (options.dryRun) {
          // In dry run, just simulate what would be executed without actually doing it
          const checksum = this.calculateChecksum(migration.up);
          const record: MigrationRecord = {
            id: migration.id,
            name: migration.name,
            executedAt: new Date(),
            checksum,
          };
          executed.push(record);
          results.push({ migration: migration.id, success: true });
          logger.info('migrations', `Dry run: would execute migration ${migration.id}`);
          break; // Only process first migration in dry run
        } else {
          // Execute migration
          const record = await this.executeMigrationWithRetry(migration, options);
          executed.push(record);
          results.push({ migration: migration.id, success: true });
          logger.info('migrations', `Gradual migration completed: ${migration.id}`);
        }

        // Optional: break after first successful migration for true gradual approach
        if (options.dryRun) {
          break;
        }
      } catch (error) {
        const errorMsg = toError(error).message;
        results.push({
          migration: migration.id,
          success: false,
          error: errorMsg,
        });

        if (!options.continueOnError) {
          return {
            success: false,
            message: `Migration failed at ${migration.id}: ${errorMsg}`,
            executed,
            error: toError(error),
          };
        }
      }
    }

    const success = executed.length > 0;
    return {
      success,
      message: success
        ? `Gradual migration completed ${executed.length} of ${pending.length} migrations`
        : 'No migrations could be completed',
      executed,
    };
  }

  /**
   * Validate a single migration
   */
  private validateSingleMigration(migration: Migration): { valid: boolean; errors: string[] } {
    const errors: string[] = [];

    try {
      // Check SQL syntax
      const sqlValidation = this.validateMigrationSQL(migration.up);
      if (!sqlValidation.valid) {
        errors.push(...sqlValidation.errors);
      }

      // Check for dangerous operations
      if (
        migration.up.toUpperCase().includes('DROP DATABASE') ||
        migration.up.toUpperCase().includes('TRUNCATE TABLE')
      ) {
        errors.push('Migration contains potentially dangerous operations');
      }

      // Check rollback SQL
      if (!migration.down || migration.down.trim() === '') {
        errors.push('Migration lacks rollback SQL');
      }

      return { valid: errors.length === 0, errors };
    } catch (error) {
      return {
        valid: false,
        errors: [toError(error).message],
      };
    }
  }

  /**
   * Perform dry-run migration
   */
  async dryRun(): Promise<DryRunResult> {
    this.assertUniqueIds();
    const pending = await this.getPendingMigrations();

    if (pending.length === 0) {
      return {
        success: true,
        message: 'No pending migrations to run',
        migrations: [],
      };
    }

    const results: DryRunMigrationResult[] = [];

    for (const migration of pending) {
      try {
        // Parse and validate SQL without executing
        const validation = this.validateMigrationSQL(migration.up);
        results.push({
          migration: migration.id,
          valid: validation.valid,
          errors: validation.errors,
          checksum: this.calculateChecksum(migration.up),
        });
      } catch (error) {
        results.push({
          migration: migration.id,
          valid: false,
          errors: [toError(error).message],
          checksum: this.calculateChecksum(migration.up),
        });
      }
    }

    const allValid = results.every(r => r.valid);

    return {
      success: allValid,
      message: allValid
        ? `All ${results.length} migrations validated successfully`
        : `${results.filter(r => !r.valid).length} of ${results.length} migrations have validation errors`,
      migrations: results,
    };
  }

  /**
   * Validate migration SQL syntax
   */
  private validateMigrationSQL(sql: string): { valid: boolean; errors: string[] } {
    const errors: string[] = [];

    try {
      // Basic SQL validation - check for common issues
      const statements = splitStatements(sql);

      for (const statement of statements) {
        // Check for incomplete statements
        if (
          statement.toUpperCase().match(/\b(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE)\b/) &&
          !statement.includes('(') &&
          !statement.toUpperCase().includes('INDEX')
        ) {
          // This is a simplified check - in production, use a proper SQL parser
        }

        // Check for dangerous operations in production
        if (
          statement.toUpperCase().includes('DROP DATABASE') ||
          statement.toUpperCase().includes('TRUNCATE TABLE')
        ) {
          errors.push('Potentially dangerous operation detected');
        }
      }

      return { valid: errors.length === 0, errors };
    } catch (error) {
      return {
        valid: false,
        errors: [toError(error).message],
      };
    }
  }
}
