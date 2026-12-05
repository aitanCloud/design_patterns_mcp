/**
 * Pins the text log line and stderr/colour behaviour shared by the three loggers
 * (services/logger Logger, utils/logger StructuredLogger, ConsoleLoggingStrategy),
 * which now use one formatter (D4). SPEC §9: diagnostics go to stderr only; ANSI
 * colour only when stderr is a TTY.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '../../src/services/logger.js';
import { StructuredLogger } from '../../src/utils/logger.js';
import { ConsoleLoggingStrategy, LogLevel } from '../../src/strategies/logging-strategy.js';

const LINE = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z ERROR svc {18}msg \{"k":1\} Error: boom\n$/;
const RED = '\x1b[31m';
const RESET = '\x1b[0m';

describe('shared text log line', () => {
  let writes: string[];
  let stdoutWrites: number;
  const originalIsTTY = process.stderr.isTTY;

  beforeEach(() => {
    writes = [];
    stdoutWrites = 0;
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stdout, 'write').mockImplementation(() => {
      stdoutWrites++;
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.stderr.isTTY = originalIsTTY;
  });

  const emitters: Array<[string, () => void]> = [
    [
      'services/logger Logger',
      () =>
        new Logger({
          level: LogLevel.DEBUG,
          format: 'text',
          enableConsole: true,
          enableFile: false,
          maxFileSize: 1,
          maxFiles: 1,
        }).error('svc', 'msg', new Error('boom'), { k: 1 }),
    ],
    [
      'utils/logger StructuredLogger',
      () =>
        new StructuredLogger({
          level: 0,
          format: 'text',
          enableConsole: true,
          enableFile: false,
          maxFileSize: 1,
          maxFiles: 1,
          includeStackTrace: false,
          structuredData: true,
        } as ConstructorParameters<typeof StructuredLogger>[0]).error(
          'svc',
          'msg',
          new Error('boom'),
          {
            k: 1,
          }
        ),
    ],
    [
      'ConsoleLoggingStrategy',
      () =>
        new ConsoleLoggingStrategy().log({
          timestamp: new Date().toISOString(),
          level: LogLevel.ERROR,
          service: 'svc',
          message: 'msg',
          data: { k: 1 },
          error: new Error('boom'),
        }),
    ],
  ];

  for (const [name, emit] of emitters) {
    it(`${name}: plain line on stderr when stderr is not a TTY`, () => {
      process.stderr.isTTY = false;
      emit();
      const line = writes.find(w => w.includes('msg'));
      expect(line).toMatch(LINE);
      expect(stdoutWrites).toBe(0);
    });

    it(`${name}: level colour only when stderr is a TTY`, () => {
      process.stderr.isTTY = true;
      emit();
      const line = writes.find(w => w.includes('msg')) ?? '';
      expect(line.startsWith(RED)).toBe(true);
      expect(line.endsWith(`${RESET}\n`)).toBe(true);
      expect(line.slice(RED.length, -`${RESET}\n`.length) + '\n').toMatch(LINE);
    });
  }
});
