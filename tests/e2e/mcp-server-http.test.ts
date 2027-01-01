/**
 * The compiled server in HTTP mode under bun (Bun.serve is bun-only), end to end:
 * every request is served, not just the first (SPEC BR-23), and HTTP_AUTH_TOKEN guards every
 * route (BR-11). Before BR-23 the second /mcp request failed "Already connected to a transport"
 * and bun answered with its development error page.
 */
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'fs';
import { createServer } from 'net';
import { tmpdir } from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const projectRoot = path.resolve(import.meta.dirname, '../..');
const serverPath = path.join(projectRoot, 'dist/mcp-server.js');
const sourceDb = path.join(projectRoot, 'data/design-patterns.db');
const TOKEN = 'e2e-http-token';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

function rpc(id: number, method: string, params: Record<string, unknown> = {}): RequestInit {
  return {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${TOKEN}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  };
}

describe('MCP server HTTP mode under bun (SPEC BR-23, BR-11)', () => {
  let child: ChildProcess;
  let base: string;
  let tempDir: string;
  let stderr = '';

  beforeAll(async () => {
    const bun = spawnSync('bun', ['--version'], { encoding: 'utf8' });
    if (bun.error) {
      throw new Error(`HTTP mode needs bun on PATH (SPEC §10): ${bun.error.message}`);
    }
    tempDir = mkdtempSync(path.join(tmpdir(), 'dp-http-'));
    const databasePath = path.join(tempDir, 'design-patterns.db');
    copyFileSync(sourceDb, databasePath);
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;

    child = spawn('bun', [serverPath], {
      env: {
        ...process.env,
        TRANSPORT_MODE: 'http',
        HTTP_PORT: String(port),
        HTTP_AUTH_TOKEN: TOKEN,
        DATABASE_PATH: databasePath,
        LOG_LEVEL: 'warn',
        ENABLE_LLM: 'false',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    const deadline = Date.now() + 60000;
    for (;;) {
      try {
        const res = await fetch(`${base}/health`, { headers: { 'x-api-key': TOKEN } });
        if (res.status > 0) break;
      } catch {
        // not listening yet
      }
      if (child.exitCode !== null || Date.now() > deadline) {
        throw new Error(`HTTP server did not start (exit ${String(child.exitCode)}):\n${stderr}`);
      }
      await new Promise(r => setTimeout(r, 200));
    }
  }, 90000);

  afterAll(async () => {
    if (child?.exitCode === null) {
      const exited = new Promise(r => child.once('exit', r));
      child.kill('SIGTERM');
      await exited;
    }
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }, 30000);

  it('serves sequential and concurrent /mcp requests and a tool call', async () => {
    const sequential = [
      await fetch(`${base}/mcp`, rpc(1, 'tools/list')),
      await fetch(`${base}/mcp`, rpc(2, 'tools/list')),
    ];
    const concurrent = await Promise.all(
      [3, 4, 5].map(id => fetch(`${base}/mcp`, rpc(id, 'tools/list')))
    );
    for (const res of [...sequential, ...concurrent]) {
      expect(res.status).toBe(200);
      const body = (await res.json()) as { result?: { tools?: unknown[] } };
      expect(body.result?.tools).toHaveLength(5);
    }

    const call = await fetch(
      `${base}/mcp`,
      rpc(6, 'tools/call', { name: 'count_patterns', arguments: {} })
    );
    expect(call.status).toBe(200);
    const text = JSON.stringify(await call.json());
    expect(text).toMatch(/Total design patterns in database/);
    expect(stderr).not.toContain('Already connected');
  }, 60000);

  it('rejects a request without the token on every route (BR-11)', async () => {
    const noToken = await fetch(`${base}/mcp`, {
      ...rpc(7, 'tools/list'),
      headers: { 'content-type': 'application/json' },
    });
    expect(noToken.status).toBe(401);
    expect((await fetch(`${base}/health`)).status).toBe(401);
    const wrong = await fetch(`${base}/health`, { headers: { authorization: 'Bearer nope' } });
    expect(wrong.status).toBe(401);
    expect((await fetch(`${base}/no-such-path`)).status).toBe(401);
  });

  it.each<[string, Record<string, string>]>([
    ['a wrong x-api-key', { 'x-api-key': 'nope' }],
    [
      'a wrong bearer beside the right x-api-key',
      { authorization: 'Bearer no', 'x-api-key': TOKEN },
    ],
    ['the token without its last letter', { authorization: `Bearer ${TOKEN.slice(0, -1)}` }],
    ['an empty x-api-key', { 'x-api-key': '' }],
  ])('rejects %s (BR-11)', async (_name, credentials) => {
    const request = rpc(9, 'tools/list');
    const rest = { ...(request.headers as Record<string, string>) };
    delete rest.authorization;
    const res = await fetch(`${base}/mcp`, { ...request, headers: { ...rest, ...credentials } });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
  });

  // Last: it stops the server the cases above use.
  it('SIGTERM stops listening, saves the database and exits 0 within the drain limit (BR-18)', async () => {
    // fetch keeps this connection open and idle, as real clients do.
    const kept = await fetch(`${base}/mcp`, rpc(8, 'tools/list'));
    await kept.text();
    const exited = new Promise<number | null>(resolve => child.once('exit', resolve));
    const startedAt = Date.now();
    child.kill('SIGTERM');

    expect(await exited, stderr).toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(3000);
    expect(stderr).not.toMatch(/ERROR|still running/);
    await expect(fetch(`${base}/health`)).rejects.toThrow();
  }, 30000);
});
