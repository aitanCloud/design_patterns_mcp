/**
 * Logging Strategy Pattern Implementation
 * The level parser, the shared text line format and the console strategy every logger uses
 */

export enum LogLevel {
  DEBUG = 0,
  INFO = 1,
  WARN = 2,
  ERROR = 3,
  FATAL = 4,
}

/**
 * A level name (`LOG_LEVEL`, config `logLevel`) as a `LogLevel`, ignoring case and whitespace;
 * unset or unknown names give `fallback`. The one parser for every logger (SPEC BR-19).
 */
export function parseLogLevel(
  name: string | undefined,
  fallback: LogLevel = LogLevel.INFO
): LogLevel {
  switch (name?.trim().toLowerCase()) {
    case 'debug':
      return LogLevel.DEBUG;
    case 'info':
      return LogLevel.INFO;
    case 'warn':
      return LogLevel.WARN;
    case 'error':
      return LogLevel.ERROR;
    case 'fatal':
      return LogLevel.FATAL;
    default:
      return fallback;
  }
}

export type LogData = string | number | boolean | null | { [key: string]: LogData } | LogData[];

/** LogData as a record for merging: objects as-is, other values under `data`, nothing as {}. */
export function toLogRecord(data: LogData | undefined): { [key: string]: LogData } {
  if (data === undefined) return {};
  if (data !== null && typeof data === 'object' && !Array.isArray(data)) return data;
  return { data };
}

const ANSI_RESET = '\x1b[0m';

const LEVEL_COLORS: Record<LogLevel, string> = {
  [LogLevel.DEBUG]: '\x1b[36m', // Cyan
  [LogLevel.INFO]: '\x1b[32m', // Green
  [LogLevel.WARN]: '\x1b[33m', // Yellow
  [LogLevel.ERROR]: '\x1b[31m', // Red
  [LogLevel.FATAL]: '\x1b[35m', // Magenta
};

/** ANSI colour for a level; reset for an unknown value. */
function ansiColorForLevel(level: LogLevel): string {
  return LEVEL_COLORS[level] ?? ANSI_RESET;
}

/** Fields of one human-readable log line. */
export interface TextLogLineFields {
  timestamp: string;
  levelName: string;
  service: string;
  message: string;
  correlationId?: string;
  duration?: number;
  data?: unknown;
  errorMessage?: string;
}

function hasLogData(data: unknown): boolean {
  if (data === undefined || data === null || data === '') return false;
  if (typeof data === 'object' && !Array.isArray(data)) return Object.keys(data).length > 0;
  return true;
}

/**
 * The one text log line format shared by every logger:
 * `<ts> <LEVEL> <service> [corr] <message> (<n>ms) <data-json> Error: <msg>`.
 * Empty data (undefined, null, '', {}) is omitted.
 */
export function formatTextLogLine(fields: TextLogLineFields): string {
  const correlationStr = fields.correlationId ? `[${fields.correlationId}] ` : '';
  const durationStr = fields.duration ? ` (${fields.duration}ms)` : '';
  const dataStr = hasLogData(fields.data) ? ` ${JSON.stringify(fields.data)}` : '';
  const errorStr = fields.errorMessage ? ` Error: ${fields.errorMessage}` : '';
  return `${fields.timestamp} ${fields.levelName.padEnd(5)} ${fields.service.padEnd(20)} ${correlationStr}${fields.message}${durationStr}${dataStr}${errorStr}`;
}

/**
 * Write one diagnostic line. MCP stdio protocol: stdout carries only JSON-RPC
 * frames, so every log line goes to stderr; ANSI colour only when `colorize`
 * is set and stderr is a TTY.
 */
export function writeDiagnosticLine(line: string, level: LogLevel, colorize = true): void {
  if (colorize && process.stderr.isTTY === true) {
    process.stderr.write(`${ansiColorForLevel(level)}${line}${ANSI_RESET}\n`);
  } else {
    process.stderr.write(`${line}\n`);
  }
}

export interface LogEntry {
  timestamp: string;
  level: LogLevel;
  service: string;
  message: string;
  data?: LogData;
  error?: Error;
  correlationId?: string;
  duration?: number;
}

/** The shared text line for a strategy LogEntry. */
export function textLineFor(entry: LogEntry): string {
  return formatTextLogLine({
    timestamp: entry.timestamp,
    levelName: LogLevel[entry.level],
    service: entry.service,
    message: entry.message,
    correlationId: entry.correlationId,
    duration: entry.duration,
    data: entry.data,
    errorMessage: entry.error?.message,
  });
}

/**
 * Base interface for logging strategies
 */
export interface LoggingStrategy {
  log(entry: LogEntry): void;
  flush?(): void;
  getStats?(): { entriesLogged: number };
}

/**
 * Console logging strategy with color output
 */
export class ConsoleLoggingStrategy implements LoggingStrategy {
  private entriesLogged = 0;

  log(entry: LogEntry): void {
    writeDiagnosticLine(textLineFor(entry), entry.level);
    this.entriesLogged++;
  }

  getStats(): { entriesLogged: number } {
    return { entriesLogged: this.entriesLogged };
  }
}
