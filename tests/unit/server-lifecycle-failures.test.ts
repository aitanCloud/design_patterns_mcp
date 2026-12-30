/**
 * SPEC BR-26, BR-18, BR-2 on the server: startup acts on failed migrations and seeding, stop()
 * ends HTTP before it closes the database and always closes it, and a bad get_health_status
 * input is the caller's error.
 */
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDesignPatternsServer } from '../../src/mcp-server.js';
import type { MCPServerConfig } from '../../src/core/config-builder.js';
import { DatabaseManager } from '../../src/services/database-manager.js';
import { MigrationManager } from '../../src/services/migrations.js';
import { PatternSeeder } from '../../src/services/pattern-seeder.js';
import { logger } from '../../src/services/logger.js';

const config: MCPServerConfig = {
  databasePath: ':memory:',
  logLevel: 'error',
  enableLLM: false,
  maxConcurrentRequests: 10,
  httpPort: 0,
};

const g = globalThis as unknown as { Bun?: unknown };
const originalBun = g.Bun;

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  g.Bun = originalBun;
});

describe('startup failures (SPEC BR-26)', () => {
  it('a failed migration stops startup with its cause', async () => {
    vi.spyOn(MigrationManager.prototype, 'migrate').mockResolvedValue({
      success: false,
      message: 'Migration failed: 1 migrations failed',
      error: new Error('near "BAD": syntax error'),
    });
    const seedAll = vi.spyOn(PatternSeeder.prototype, 'seedAll');

    await expect(createDesignPatternsServer(config).initialize()).rejects.toThrow(
      /Migration failed: 1 migrations failed.*near "BAD"/
    );
    expect(seedAll).not.toHaveBeenCalled();
  });

  it('failed seeding with no patterns in the database stops startup', async () => {
    vi.spyOn(PatternSeeder.prototype, 'seedAll').mockResolvedValue({
      success: false,
      message: 'Seeding failed: no catalog',
      errors: ['no catalog'],
    });
    await expect(createDesignPatternsServer(config).initialize()).rejects.toThrow(/no catalog/);
  });

  it('no patterns in the database stops startup even when seeding reports success', async () => {
    vi.spyOn(PatternSeeder.prototype, 'seedAll').mockResolvedValue({
      success: true,
      message: 'Successfully seeded 0 patterns',
      errors: [],
    });
    await expect(createDesignPatternsServer(config).initialize()).rejects.toThrow(
      /No patterns to serve/
    );
  });

  it('failed seeding of some patterns is logged and the server still starts', async () => {
    // The first catalog file is unparseable; the rest seed.
    vi.spyOn(JSON, 'parse').mockImplementationOnce(() => {
      throw new SyntaxError('bad catalog file');
    });
    const error = vi.spyOn(logger, 'error');
    const server = createDesignPatternsServer(config);

    await server.initialize();

    expect(error).toHaveBeenCalledWith(
      'mcp-server',
      expect.stringMatching(/Starting without some patterns.*with 1 errors/),
      expect.objectContaining({ message: expect.stringContaining('bad catalog file') as string })
    );
    await server.stop();
  });
});

describe('stop() (SPEC BR-18)', () => {
  function serveWith(stop: (force?: boolean) => Promise<void>): void {
    g.Bun = { serve: () => ({ stop }) };
  }

  it('stops HTTP first, then closes the database', async () => {
    const order: string[] = [];
    serveWith(() => {
      order.push('http');
      return Promise.resolve();
    });
    vi.spyOn(DatabaseManager.prototype, 'close').mockImplementation(() => {
      order.push('db');
      return Promise.resolve();
    });
    const server = createDesignPatternsServer(config);
    await server.startHttp();
    await server.stop();
    expect(order).toEqual(['http', 'db']);
  });

  it('requests that do not drain are cut off after the drain limit, and logged', async () => {
    vi.useFakeTimers();
    const calls: Array<boolean | undefined> = [];
    serveWith(force => {
      calls.push(force);
      return force ? Promise.resolve() : new Promise<void>(() => undefined);
    });
    const close = vi.spyOn(DatabaseManager.prototype, 'close').mockResolvedValue();
    const warn = vi.spyOn(logger, 'warn');
    const server = createDesignPatternsServer(config);
    await server.startHttp();

    const stopped = server.stop();
    await vi.advanceTimersByTimeAsync(2999);
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await stopped;

    expect(calls).toEqual([undefined, true]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('http-transport', expect.stringContaining('3000 ms'));
  });

  it('a short SHUTDOWN_TIMEOUT_MS shortens the drain, leaving time to save the database', async () => {
    vi.useFakeTimers();
    vi.stubEnv('SHUTDOWN_TIMEOUT_MS', '2000');
    serveWith(force => (force ? Promise.resolve() : new Promise<void>(() => undefined)));
    const close = vi.spyOn(DatabaseManager.prototype, 'close').mockResolvedValue();
    const server = createDesignPatternsServer(config);
    await server.startHttp();

    const stopped = server.stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(close).toHaveBeenCalledTimes(1);
    await stopped;
  });

  it('a failed HTTP stop is reported, and the database is still closed', async () => {
    serveWith(() => Promise.reject(new Error('listener broke')));
    const close = vi.spyOn(DatabaseManager.prototype, 'close').mockResolvedValue();
    const server = createDesignPatternsServer(config);
    await server.startHttp();
    await expect(server.stop()).rejects.toThrow('listener broke');
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('get_health_status input (SPEC BR-2)', () => {
  const call = (args: unknown): Promise<unknown> =>
    (
      createDesignPatternsServer(config) as unknown as {
        handleGetHealthStatus: (args: unknown) => Promise<unknown>;
      }
    ).handleGetHealthStatus(args);

  it.each([
    ['a checkName that is not a string', { checkName: 5 }, ErrorCode.InvalidRequest, /checkName/],
    ['an unknown check', { checkName: 'nope' }, ErrorCode.InvalidParams, /nope.*database/],
  ])("%s is the caller's error, naming it", async (_label, args, code, message) => {
    const error: unknown = await call(args).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(McpError);
    expect((error as McpError).code).toBe(code);
    expect((error as McpError).message).toMatch(message);
  });
});
