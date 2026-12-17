/**
 * Enhanced Structured JSON Logger for Design Patterns MCP Server
 * Provides comprehensive logging with structured data, correlation IDs,
 * performance tracking, and multiple output formats
 */

import { writeFileSync, existsSync, mkdirSync } from 'fs';
import { dirname } from 'path';
import {
  LogLevel,
  formatTextLogLine,
  parseLogLevel,
  writeDiagnosticLine,
} from '../strategies/logging-strategy.js';

interface StructuredLogEntry {
  timestamp: string;
  level: string;
  service: string;
  message: string;
  correlationId?: string;
  requestId?: string;
  userId?: string;
  sessionId?: string;
  operation?: string;
  duration?: number;
  statusCode?: number;
  method?: string;
  url?: string;
  userAgent?: string;
  ip?: string;
  data?: Record<string, unknown>;
  error?: {
    name: string;
    message: string;
    stack?: string;
    code?: string;
  };
  performance?: {
    memoryUsage?: NodeJS.MemoryUsage;
    cpuUsage?: NodeJS.CpuUsage;
    uptime?: number;
  };
  context?: Record<string, unknown>;
}

interface LoggerConfig {
  level: LogLevel;
  format: 'json' | 'text' | 'pretty';
  enableConsole: boolean;
  enableFile: boolean;
  logFile?: string;
  maxFileSize: number;
  maxFiles: number;
  enableRotation: boolean;
  enableCompression: boolean;
  structuredData: boolean;
  includeStackTrace: boolean;
  includePerformanceMetrics: boolean;
}

export class StructuredLogger {
  private config: LoggerConfig;
  private currentFileSize = 0;
  private fileIndex = 0;

  constructor(config: LoggerConfig) {
    this.config = config;
  }

  /**
   * Log debug message with structured data
   */
  debug(
    service: string,
    message: string,
    data?: Record<string, unknown>,
    context?: Record<string, unknown>
  ): void {
    this.log(LogLevel.DEBUG, service, message, data, undefined, context);
  }

  /**
   * Log info message with structured data
   */
  info(
    service: string,
    message: string,
    data?: Record<string, unknown>,
    context?: Record<string, unknown>
  ): void {
    this.log(LogLevel.INFO, service, message, data, undefined, context);
  }

  /**
   * Log warning message with structured data
   */
  warn(
    service: string,
    message: string,
    data?: Record<string, unknown>,
    context?: Record<string, unknown>
  ): void {
    this.log(LogLevel.WARN, service, message, data, undefined, context);
  }

  /**
   * Log error message with structured error data
   */
  error(
    service: string,
    message: string,
    error?: Error,
    data?: Record<string, unknown>,
    context?: Record<string, unknown>
  ): void {
    this.log(LogLevel.ERROR, service, message, data, error, context);
  }

  /**
   * Log fatal error message
   */
  fatal(
    service: string,
    message: string,
    error?: Error,
    data?: Record<string, unknown>,
    context?: Record<string, unknown>
  ): void {
    this.log(LogLevel.FATAL, service, message, data, error, context);
  }

  /**
   * Log HTTP request with structured data
   */
  http(
    service: string,
    method: string,
    url: string,
    statusCode: number,
    duration: number,
    userAgent?: string,
    ip?: string,
    context?: Record<string, unknown>
  ): void {
    this.log(
      LogLevel.INFO,
      service,
      `HTTP ${method} ${url}`,
      {
        method,
        url,
        statusCode,
        duration,
        userAgent,
        ip,
      },
      undefined,
      context
    );
  }

  /**
   * Log database operation with performance data
   */
  database(
    service: string,
    operation: string,
    table: string,
    duration: number,
    recordCount?: number,
    context?: Record<string, unknown>
  ): void {
    this.log(
      LogLevel.INFO,
      service,
      `Database ${operation} on ${table}`,
      {
        operation,
        table,
        duration,
        recordCount,
      },
      undefined,
      context
    );
  }

  /**
   * Log performance timing with detailed metrics
   */
  timing(
    service: string,
    operation: string,
    duration: number,
    data?: Record<string, unknown>,
    context?: Record<string, unknown>
  ): void {
    const performanceData = this.config.includePerformanceMetrics
      ? {
          memoryUsage: process.memoryUsage(),
          cpuUsage: process.cpuUsage(),
          uptime: process.uptime(),
        }
      : undefined;

    this.log(
      LogLevel.INFO,
      service,
      `Operation completed: ${operation}`,
      {
        ...data,
        operation,
        duration,
        durationUnit: 'ms',
      },
      undefined,
      {
        ...context,
        performance: performanceData,
      }
    );
  }

  /**
   * Create child logger with service context
   */
  child(service: string): StructuredLogger {
    return new ChildStructuredLogger(this, service);
  }

  /**
   * Internal structured logging method
   */
  private log(
    level: LogLevel,
    service: string,
    message: string,
    data?: Record<string, unknown>,
    error?: Error,
    context?: Record<string, unknown>
  ): void {
    // Check if we should log this level
    if (level < this.config.level) {
      return;
    }

    const entry: StructuredLogEntry = {
      timestamp: new Date().toISOString(),
      level: LogLevel[level],
      service,
      message,
      ...context,
      data: this.config.structuredData ? data : undefined,
      error: error
        ? {
            name: error.name,
            message: error.message,
            code: (error as Error & { code?: string }).code,
            stack: this.config.includeStackTrace ? error.stack : undefined,
          }
        : undefined,
    };

    // Written at once, in order (SPEC BR-19): a buffered line is lost if the process exits first.
    this.writeEntry(entry);
  }

  /**
   * Write log entry to configured outputs
   */
  private writeEntry(entry: StructuredLogEntry): void {
    const formattedEntry = this.formatEntry(entry);

    if (this.config.enableConsole) {
      writeDiagnosticLine(
        formattedEntry,
        LogLevel[entry.level as keyof typeof LogLevel],
        this.config.format === 'text'
      );
    }

    if (this.config.enableFile && this.config.logFile) {
      this.writeToFile(formattedEntry);
    }
  }

  /**
   * Format log entry based on configuration
   */
  private formatEntry(entry: StructuredLogEntry): string {
    switch (this.config.format) {
      case 'json':
        return JSON.stringify(entry, null, this.config.structuredData ? 2 : 0);

      case 'pretty':
        return this.formatPretty(entry);

      case 'text':
      default:
        return this.formatText(entry);
    }
  }

  /**
   * Format entry as pretty-printed JSON
   */
  private formatPretty(entry: StructuredLogEntry): string {
    // MCP stdio protocol: never embed ANSI colors in the payload emitted by
    // the logger itself; coloring happens only in writeToConsole on a TTY.
    const jsonStr = JSON.stringify(entry, null, 2);
    return jsonStr;
  }

  /**
   * Format entry as human-readable text
   */
  private formatText(entry: StructuredLogEntry): string {
    return formatTextLogLine({
      timestamp: entry.timestamp,
      levelName: entry.level,
      service: entry.service,
      message: entry.message,
      correlationId: entry.correlationId,
      duration: entry.duration,
      data: entry.data,
      errorMessage: entry.error?.message,
    });
  }

  /**
   * Write to log file with rotation support
   */
  private writeToFile(formattedEntry: string): void {
    try {
      if (!this.config.logFile) return;

      // Ensure log directory exists
      const logDir = dirname(this.config.logFile);
      if (!existsSync(logDir)) {
        mkdirSync(logDir, { recursive: true });
      }

      // Check if rotation is needed
      if (this.config.enableRotation && this.currentFileSize >= this.config.maxFileSize) {
        this.rotateLogFile();
      }

      // Write to file
      const entryWithNewline = `${formattedEntry}\n`;
      writeFileSync(this.config.logFile, entryWithNewline, { flag: 'a' });
      this.currentFileSize += Buffer.byteLength(entryWithNewline, 'utf8');
    } catch (error) {
      // Fallback to console if file logging fails
      console.error('Failed to write to log file:', error);
    }
  }

  /**
   * Rotate log file when size limit is reached
   */
  private rotateLogFile(): void {
    if (!this.config.logFile) return;

    try {
      // Rename current file
      const rotatedFile = `${this.config.logFile}.${this.fileIndex}`;
      if (existsSync(this.config.logFile)) {
        writeFileSync(rotatedFile, '');
        // In a real implementation, you'd copy the content here
      }

      // Reset current file
      writeFileSync(this.config.logFile, '');
      this.currentFileSize = 0;
      this.fileIndex = (this.fileIndex + 1) % this.config.maxFiles;
    } catch (error) {
      console.error('Failed to rotate log file:', error);
    }
  }

  /**
   * Get current log statistics
   */
  getStats(): {
    currentFileSize: number;
    fileIndex: number;
  } {
    return {
      currentFileSize: this.currentFileSize,
      fileIndex: this.fileIndex,
    };
  }
}

/**
 * Child logger that inherits configuration but adds service context
 */
class ChildStructuredLogger extends StructuredLogger {
  private parentLogger: StructuredLogger;
  private serviceName: string;

  constructor(parent: StructuredLogger, service: string) {
    // Create a minimal config for the child - it will delegate to parent
    super({
      level: LogLevel.DEBUG,
      format: 'json',
      enableConsole: false,
      enableFile: false,
      maxFileSize: 0,
      maxFiles: 0,
      enableRotation: false,
      enableCompression: false,
      structuredData: true,
      includeStackTrace: false,
      includePerformanceMetrics: false,
    });

    this.parentLogger = parent;
    this.serviceName = service;
  }

  debug(
    service: string,
    message: string,
    data?: Record<string, unknown>,
    context?: Record<string, unknown>
  ): void {
    this.parentLogger.debug(service || this.serviceName, message, data, context);
  }

  info(
    service: string,
    message: string,
    data?: Record<string, unknown>,
    context?: Record<string, unknown>
  ): void {
    this.parentLogger.info(service || this.serviceName, message, data, context);
  }

  warn(
    service: string,
    message: string,
    data?: Record<string, unknown>,
    context?: Record<string, unknown>
  ): void {
    this.parentLogger.warn(service || this.serviceName, message, data, context);
  }

  error(
    service: string,
    message: string,
    error?: Error,
    data?: Record<string, unknown>,
    context?: Record<string, unknown>
  ): void {
    this.parentLogger.error(service || this.serviceName, message, error, data, context);
  }

  fatal(
    service: string,
    message: string,
    error?: Error,
    data?: Record<string, unknown>,
    context?: Record<string, unknown>
  ): void {
    this.parentLogger.fatal(service || this.serviceName, message, error, data, context);
  }

  http(
    service: string,
    method: string,
    url: string,
    statusCode: number,
    duration: number,
    userAgent?: string,
    ip?: string,
    context?: Record<string, unknown>
  ): void {
    this.parentLogger.http(
      service || this.serviceName,
      method,
      url,
      statusCode,
      duration,
      userAgent,
      ip,
      context
    );
  }

  database(
    service: string,
    operation: string,
    table: string,
    duration: number,
    recordCount?: number,
    context?: Record<string, unknown>
  ): void {
    this.parentLogger.database(
      service || this.serviceName,
      operation,
      table,
      duration,
      recordCount,
      context
    );
  }

  timing(
    service: string,
    operation: string,
    duration: number,
    data?: Record<string, unknown>,
    context?: Record<string, unknown>
  ): void {
    this.parentLogger.timing(service || this.serviceName, operation, duration, data, context);
  }

  child(service: string): StructuredLogger {
    return new ChildStructuredLogger(this.parentLogger, service);
  }
}

// Default configuration
const DEFAULT_STRUCTURED_LOGGER_CONFIG: LoggerConfig = {
  level: LogLevel.INFO,
  format: 'json',
  enableConsole: true,
  enableFile: true,
  logFile: './logs/design-patterns-mcp.log',
  maxFileSize: 10 * 1024 * 1024, // 10MB
  maxFiles: 5,
  enableRotation: true,
  enableCompression: false,
  structuredData: true,
  includeStackTrace: true,
  includePerformanceMetrics: false,
};

// Factory function
function createStructuredLogger(config?: Partial<LoggerConfig>): StructuredLogger {
  const finalConfig = { ...DEFAULT_STRUCTURED_LOGGER_CONFIG, ...config };
  return new StructuredLogger(finalConfig);
}

// Global logger instance
// Its level is `LOG_LEVEL` (SPEC BR-19), like the other loggers.
export const structuredLogger = createStructuredLogger({
  level: parseLogLevel(process.env.LOG_LEVEL),
});
