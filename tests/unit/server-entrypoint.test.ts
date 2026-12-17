/**
 * SPEC BR-18: the server entrypoint runs however it is launched, and stops cleanly when its
 * stdio client goes away.
 * - `isMainModule` compares real paths, so a bin started through a symlink (npm/npx install
 *   bins as symlinks) or from a path with URL-escaped characters still runs `main()`.
 * - In stdio mode, stdin EOF runs the same graceful shutdown as SIGTERM (database closed and
 *   written back, "Server stopped" logged), once, and the process exits 0.
 * The child-process cases run the compiled server (built by the global setup).
 */
import { spawnSync } from 'child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isMainModule } from '../../src/core/path-resolver.js';
import { createShutdownHandler, parseShutdownTimeoutMs } from '../../src/mcp-server.js';
import { logger } from '../../src/services/logger.js';

const projectRoot = path.resolve(import.meta.dirname, '..', '..');
const serverEntry = path.join(projectRoot, 'dist', 'mcp-server.js');
const builtDatabase = path.join(projectRoot, 'data', 'design-patterns.db');

describe('isMainModule (BR-18)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'dp main module '));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('matches the script itself, including a path with spaces', () => {
    const file = path.join(dir, 'entry.js');
    writeFileSync(file, '');
    expect(isMainModule(pathToFileURL(file).href, file)).toBe(true);
  });

  it('matches when the script was started through a symlink', () => {
    const file = path.join(dir, 'entry.js');
    writeFileSync(file, '');
    const binDir = path.join(dir, 'bin');
    mkdirSync(binDir);
    const link = path.join(binDir, 'design-patterns-mcp');
    symlinkSync(file, link);
    expect(isMainModule(pathToFileURL(file).href, link)).toBe(true);
  });

  it('does not match another script, a missing argv[1] or a path that does not exist', () => {
    const file = path.join(dir, 'entry.js');
    const other = path.join(dir, 'other.js');
    writeFileSync(file, '');
    writeFileSync(other, '');
    const url = pathToFileURL(file).href;
    expect(isMainModule(url, other)).toBe(false);
    expect(isMainModule(url, undefined)).toBe(false);
    expect(isMainModule(url, path.join(dir, 'missing.js'))).toBe(false);
  });
});

describe('compiled server entrypoint (BR-18)', () => {
  let dir: string;
  let databasePath: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'dp-entry-'));
    databasePath = path.join(dir, 'patterns.db');
    copyFileSync(builtDatabase, databasePath);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function runServer(script: string) {
    return spawnSync(process.execPath, [script], {
      cwd: dir,
      input: '', // stdin is closed at once: the client went away
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, DATABASE_PATH: databasePath, LOG_LEVEL: 'info' },
    });
  }

  function expectCleanEofShutdown(result: ReturnType<typeof runServer>) {
    expect(result.error).toBeUndefined();
    expect(result.stderr).toContain('Server started and listening on stdio');
    expect(result.stderr).toContain('Received stdin EOF, shutting down gracefully');
    expect(result.stderr.match(/Server stopped/g)).toHaveLength(1);
    expect(result.status).toBe(0);
  }

  it('shuts down gracefully on stdin EOF', () => {
    expectCleanEofShutdown(runServer(serverEntry));
  });

  it('starts when launched through a symlinked bin', () => {
    const link = path.join(dir, 'design-patterns-mcp');
    symlinkSync(serverEntry, link);
    expectCleanEofShutdown(runServer(link));
  });
});

describe('createShutdownHandler (BR-18)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('stdin EOF then SIGTERM during the stop runs stop once and exits 0 once', async () => {
    vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    const stop = vi.fn(() => new Promise<void>(resolve => setTimeout(resolve, 20)));
    const exit = vi.fn();
    const shutdown = createShutdownHandler(stop, exit);

    const first = shutdown('stdin EOF');
    const second = shutdown('SIGTERM'); // arrives while the first stop is still running
    await Promise.all([first, second]);

    expect(stop).toHaveBeenCalledTimes(1);
    expect(exit.mock.calls).toEqual([[0]]);
  });

  it('a failing stop is logged with its trigger and exits 1', async () => {
    vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const exit = vi.fn();
    const shutdown = createShutdownHandler(
      () => Promise.reject(new Error('db write failed')),
      exit
    );

    await shutdown('SIGINT');

    expect(error).toHaveBeenCalledWith('main', 'Error during SIGINT shutdown', expect.any(Error));
    expect(exit.mock.calls).toEqual([[1]]);
  });

  it('a stop that never settles is logged with its trigger and exits 1 after the timeout', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(logger, 'info').mockImplementation(() => undefined);
      const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
      const exit = vi.fn();
      const shutdown = createShutdownHandler(() => new Promise<void>(() => undefined), exit, 50);

      const done = shutdown('SIGTERM');
      await vi.advanceTimersByTimeAsync(49);
      expect(exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await done;

      expect(error).toHaveBeenCalledWith(
        'main',
        'SIGTERM shutdown did not finish within 50 ms, exiting',
        expect.any(Error)
      );
      expect(exit.mock.calls).toEqual([[1]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a trigger during shutdown is logged and does not run stop again', async () => {
    vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const stop = vi.fn(() => new Promise<void>(resolve => setTimeout(resolve, 20)));
    const exit = vi.fn();
    const shutdown = createShutdownHandler(stop, exit);

    const first = shutdown('SIGTERM');
    const second = shutdown('SIGINT');
    await Promise.all([first, second]);

    expect(stop).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'main',
      'Received SIGINT while the SIGTERM shutdown is running; still waiting for it'
    );
  });
});

describe('parseShutdownTimeoutMs (BR-18)', () => {
  it('defaults to 10000 ms when unset, and reads a positive integer', () => {
    expect(parseShutdownTimeoutMs(undefined)).toBe(10_000);
    expect(parseShutdownTimeoutMs('2500')).toBe(2500);
  });

  it.each(['0', '-5', 'abc', '1.5', ''])('falls back to 10000 ms for %j', value => {
    expect(parseShutdownTimeoutMs(value)).toBe(10_000);
  });
});
