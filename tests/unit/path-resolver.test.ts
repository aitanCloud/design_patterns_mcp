import { afterEach, describe, expect, it, vi } from 'vitest';
import { MCPServerConfigBuilder } from '../../src/core/config-builder.js';
import {
  resolveDatabasePath,
  resolveDatabasePathFromEnv,
  resolvePatternsPath,
  resolveProjectRoot,
} from '../../src/core/path-resolver.js';

describe('path-resolver', () => {
  it('resolves project root from src modules', () => {
    const root = resolveProjectRoot(
      'file:///workspace/design_patterns_mcp/src/core/config-builder.ts'
    );
    expect(root).toBe('/workspace/design_patterns_mcp');
  });

  it('resolves project root from dist modules', () => {
    const root = resolveProjectRoot('file:///workspace/design_patterns_mcp/dist/mcp-server.js');
    expect(root).toBe('/workspace/design_patterns_mcp');
  });

  it('resolves default runtime paths from module url', () => {
    expect(resolvePatternsPath('file:///workspace/design_patterns_mcp/src/mcp-server.ts')).toBe(
      '/workspace/design_patterns_mcp/data/patterns'
    );
    expect(
      resolveDatabasePath(undefined, 'file:///workspace/design_patterns_mcp/dist/mcp-server.js')
    ).toBe('/workspace/design_patterns_mcp/data/design-patterns.db');
  });

  it('preserves explicit database path overrides', () => {
    expect(
      resolveDatabasePath(
        '/custom/database.db',
        'file:///workspace/design_patterns_mcp/src/mcp-server.ts'
      )
    ).toBe('/custom/database.db');
  });

  it('resolveDatabasePathFromEnv uses DATABASE_PATH when set, else the package path (BR-15)', () => {
    const url = 'file:///workspace/design_patterns_mcp/dist/cli/migrate.js';
    const packaged = '/workspace/design_patterns_mcp/data/design-patterns.db';
    expect(resolveDatabasePathFromEnv({ DATABASE_PATH: '/srv/dp.db' }, url)).toBe('/srv/dp.db');
    expect(resolveDatabasePathFromEnv({ DATABASE_PATH: ' /srv/dp.db ' }, url)).toBe('/srv/dp.db');
    expect(resolveDatabasePathFromEnv({}, url)).toBe(packaged);
    expect(resolveDatabasePathFromEnv({ DATABASE_PATH: '' }, url)).toBe(packaged);
    expect(resolveDatabasePathFromEnv({ DATABASE_PATH: '   ' }, url)).toBe(packaged);
  });
});

describe('server config uses the same DATABASE_PATH rule as the CLIs (BR-15)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('trims DATABASE_PATH, as the CLI bins do', () => {
    vi.stubEnv('DATABASE_PATH', ' /srv/dp.db ');
    expect(MCPServerConfigBuilder.fromEnvironment().build().databasePath).toBe('/srv/dp.db');
  });

  it('treats a blank DATABASE_PATH as unset', () => {
    vi.stubEnv('DATABASE_PATH', '   ');
    expect(MCPServerConfigBuilder.fromEnvironment().build().databasePath).toBe(
      resolveDatabasePathFromEnv({})
    );
  });
});
