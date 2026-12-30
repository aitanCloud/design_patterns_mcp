/**
 * SPEC BR-23: HTTP mode serves every request. `startHttpServer` connects a fresh MCP `Server`
 * (from `createMcpServer`) to each request's stateless transport, because the SDK refuses a
 * second `connect` on one Server. A request that fails is logged and answered with a JSON 500
 * that carries no stack. Bun.serve is replaced by a capture so the handlers run under vitest.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { startHttpServer } from '../../src/mcp/http-transport.js';
import type { MCPServerConfig } from '../../src/core/config-builder.js';

interface ServeOptions {
  fetch: (this: void, req: Request) => Promise<Response>;
  error?: (this: void, error: Error) => Response | Promise<Response>;
  development?: boolean;
}

const g = globalThis as unknown as { Bun?: { serve: (o: ServeOptions) => unknown } };
const originalBun = g.Bun;

function captureServe(): { options: () => ServeOptions } {
  let captured: ServeOptions | undefined;
  g.Bun = {
    serve: (o: ServeOptions) => {
      captured = o;
      return {};
    },
  };
  return {
    options: () => {
      if (!captured) throw new Error('Bun.serve was not called');
      return captured;
    },
  };
}

function toolServer(): Server {
  const server = new Server({ name: 't', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
  return server;
}

function listTools(id: number): Request {
  return new Request('http://127.0.0.1/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list', params: {} }),
  });
}

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const config = { httpPort: 0 } as MCPServerConfig;

describe('HTTP transport requests (SPEC BR-23)', () => {
  afterEach(() => {
    g.Bun = originalBun;
    vi.clearAllMocks();
  });

  it('answers sequential and concurrent requests, one MCP server per request', async () => {
    const serve = captureServe();
    const createMcpServer = vi.fn(toolServer);
    await startHttpServer({
      config,
      createMcpServer,
      logger: logger as never,
      drainTimeoutMs: 1000,
    });
    const { fetch } = serve.options();

    const sequential = [await fetch(listTools(1)), await fetch(listTools(2))];
    const concurrent = await Promise.all([3, 4, 5].map(id => fetch(listTools(id))));

    for (const res of [...sequential, ...concurrent]) {
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ result: { tools: [] } });
    }
    expect(createMcpServer).toHaveBeenCalledTimes(5);
  });

  it.each(['GET', 'DELETE'])(
    '%s /mcp is 405 with Allow: POST and builds no MCP server (stateless: no SSE stream, no session)',
    async method => {
      const serve = captureServe();
      const createMcpServer = vi.fn(toolServer);
      await startHttpServer({
        config,
        createMcpServer,
        logger: logger as never,
        drainTimeoutMs: 1000,
      });
      const { fetch } = serve.options();

      const res = await fetch(
        new Request('http://127.0.0.1/mcp', {
          method,
          headers: { accept: 'text/event-stream' },
        })
      );

      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('POST');
      expect(await res.json()).toMatchObject({
        jsonrpc: '2.0',
        error: { message: 'Method not allowed.' },
      });
      expect(createMcpServer).not.toHaveBeenCalled();
    }
  );

  it('a failed request is logged and answered with a JSON 500 without the stack', async () => {
    const serve = captureServe();
    await startHttpServer({
      config,
      createMcpServer: () => {
        throw new Error('server factory broke');
      },
      logger: logger as never,
      drainTimeoutMs: 1000,
    });
    const { fetch, error, development } = serve.options();
    expect(development).toBe(false);

    let thrown: unknown;
    try {
      await fetch(listTools(1));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Error);
    if (!error) throw new Error('Bun.serve got no error handler');

    const res = await error(thrown as Error);
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(JSON.parse(body)).toEqual({ error: 'Internal server error' });
    expect(body).not.toContain('server factory broke');
    expect(logger.error).toHaveBeenCalledWith(
      'http-transport',
      'HTTP request failed',
      expect.objectContaining({ message: 'server factory broke' })
    );
  });
});
