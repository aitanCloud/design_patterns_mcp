/**
 * Base CLI Command with Common Database Lifecycle Management
 * Provides standardized database initialization, error handling, and logging
 */

import {
  initializeDatabaseManager,
  closeDatabaseManager,
} from '../../services/database-manager.js';
import { logger } from '../../services/logger.js';
import { resolveDatabasePathFromEnv } from '../../core/path-resolver.js';
import { toError } from '../../utils/type-guards.js';
import type { CLICommand, DBConfig } from './cli-command.js';

export abstract class BaseCLICommand implements CLICommand {
  abstract readonly name: string;
  readonly description?: string;

  /**
   * True for commands that need a database an earlier step built (they must not create an
   * empty one). Override in subclasses.
   */
  protected readonly requiresExistingDatabase: boolean = false;

  /**
   * Database configuration for this command. The path follows SPEC BR-15 (`DATABASE_PATH`, else
   * the package's `data/design-patterns.db`, never the cwd). Override to return undefined if the
   * command doesn't need the database.
   */
  protected getDbConfig(): DBConfig | undefined {
    return {
      filename: resolveDatabasePathFromEnv(),
      options: {
        readonly: false,
        fileMustExist: this.requiresExistingDatabase,
        timeout: 5000,
        verbose: (message: string) => logger.debug(this.name, message),
      },
    };
  }

  /**
   * Hook called before command execution
   */
  protected async preExecute(_args?: string[]): Promise<void> {
    // Override in subclasses if needed
  }

  /**
   * Main command logic - must be implemented by subclasses
   */
  protected abstract run(args?: string[]): Promise<void>;

  /**
   * Hook called after command execution
   */
  protected async postExecute(_args?: string[]): Promise<void> {
    // Override in subclasses if needed
  }

  /**
   * Execute command with full lifecycle management
   */
  async execute(args?: string[]): Promise<void> {
    logger.info(this.name, `Starting ${this.name} command`);

    const dbConfig = this.getDbConfig();

    try {
      if (dbConfig) await initializeDatabaseManager(dbConfig);
      try {
        await this.preExecute(args);
        await this.run(args);
        await this.postExecute(args);
      } catch (error) {
        // Keep the command's own error: a failing close here is logged, not thrown over it.
        await this.closeDatabase(dbConfig).catch((closeError: unknown) => {
          logger.warn(this.name, 'Error closing database connection', toError(closeError));
        });
        throw error;
      }
      // Closing writes the database file (SPEC BR-6), so the command has succeeded only after it.
      await this.closeDatabase(dbConfig);
      logger.info(this.name, `✅ ${this.name} completed successfully`);
    } catch (error) {
      logger.error(this.name, `${this.name} failed`, toError(error));
      // Re-throw: the bin prints it and exits 1 (SPEC BR-27)
      throw error;
    }
  }

  private async closeDatabase(dbConfig: DBConfig | undefined): Promise<void> {
    if (!dbConfig) return;
    await closeDatabaseManager();
    logger.debug(this.name, 'Database connection closed');
  }
}
