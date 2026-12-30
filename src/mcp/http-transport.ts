/**
 * HTTP transport for MCP server (Streamable HTTP + health endpoint).
 *
 * Stateless (SPEC BR-23): each `/mcp` request gets its own transport and its own MCP `Server`
 * from `createMcpServer`, because the SDK allows one transport per Server. A request that
 * fails is logged and answered with a JSON 500 that carries no stack.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { runWithClientKey } from '../utils/rate-limiter.js';
import { HealthCheckService } from '../health/health-check-service.js';
import { mapHealthOverallToHttp } from './health-status-mapper.js';
import type { Logger } from '../services/logger.js';
import type { MCPServerConfig } from '../core/config-builder.js';
import { createHealthCache, type HealthCache } from './health-cache.js';
import { toError } from '../utils/type-guards.js';

export interface HttpTransportOptions {
  config: MCPServerConfig;
  /** Builds a Server with the tool and resource handlers; called once per `/mcp` request. */
  createMcpServer: () => Server;
  healthService?: HealthCheckService;
  logger: Logger;
  healthCacheTtlMs?: number;
  healthCache?: HealthCache;
}

export interface HttpServerHandle {
  /** Refuse new connections and wait for running requests, at most HTTP_DRAIN_TIMEOUT_MS. */
  stop(): Promise<void>;
}

/** Well inside the 10 s shutdown limit, which must also cover writing the database (BR-18). */
const HTTP_DRAIN_TIMEOUT_MS = 3000;

export function startHttpServer(options: HttpTransportOptions): Promise<HttpServerHandle> {
  const { config, createMcpServer, healthService, logger } = options;
  const port = config.httpPort ?? 3000;
  const hostname = config.httpBindHost ?? '127.0.0.1';
  const healthPath = config.healthCheckPath ?? '/health';
  const mcpEndpoint = config.mcpEndpoint ?? '/mcp';
  const authToken =
    typeof config.httpAuthToken === 'string' && config.httpAuthToken.length > 0
      ? config.httpAuthToken
      : undefined;
  const healthCache: HealthCache =
    options.healthCache ?? createHealthCache({ ttlMs: options.healthCacheTtlMs });

  const httpServer = Bun.serve({
    hostname,
    port,
    idleTimeout: 255,
    // Production error handling: never Bun's development error page (stack, cwd) to a client.
    development: false,
    error(error: Error): Response {
      logger.error('http-transport', 'HTTP request failed', error);
      return new Response(JSON.stringify({ error: 'Internal server error' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    },
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);

      if (authToken) {
        const authorization = req.headers.get('authorization');
        const bearer = authorization?.startsWith('Bearer ')
          ? authorization.slice('Bearer '.length)
          : authorization;
        const apiKey = req.headers.get('x-api-key');
        const provided = bearer ?? apiKey;
        if (provided !== authToken) {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }

      if (url.pathname === healthPath || url.pathname === '/health') {
        if (healthService) {
          let report = healthCache.get();
          if (!report) {
            report = await healthService.checkAll();
            healthCache.set(report);
          }
          const statusCode = mapHealthOverallToHttp(report.overall);
          return new Response(JSON.stringify(report), {
            status: statusCode,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ status: 'healthy' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.pathname === mcpEndpoint || url.pathname.startsWith(`${mcpEndpoint}/`)) {
        // Stateless JSON mode has no SSE stream (GET) and no session to end (DELETE). Answering
        // 405 tells SDK clients so; a GET served as an instantly-closed stream made them
        // reconnect about once a second for the whole connection (SPEC BR-23).
        if (req.method !== 'POST') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32000, message: 'Method not allowed.' },
              id: null,
            }),
            { status: 405, headers: { 'Content-Type': 'application/json', Allow: 'POST' } }
          );
        }

        const clientKey =
          req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
          req.headers.get('x-api-key') ??
          req.headers.get('x-real-ip') ??
          'http-anonymous';

        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });

        const mcpServer = createMcpServer();
        await mcpServer.connect(transport);
        try {
          return await runWithClientKey(clientKey, () => transport.handleRequest(req));
        } finally {
          // JSON response mode: the Response is complete, so this request's server is done.
          mcpServer.close().catch((error: unknown) => {
            logger.warn('http-transport', 'Closing the request MCP server failed', {
              error: toError(error).message,
            });
          });
        }
      }

      return new Response('Not Found', { status: 404 });
    },
  });

  logger.info('mcp-server', `HTTP server listening on ${hostname}:${port}`);
  return Promise.resolve({
    async stop(): Promise<void> {
      let timer: NodeJS.Timeout | undefined;
      const drainTimeout = new Promise<'timeout'>(resolve => {
        timer = setTimeout(() => resolve('timeout'), HTTP_DRAIN_TIMEOUT_MS);
      });
      try {
        const drained = httpServer.stop().then(() => 'drained' as const);
        if ((await Promise.race([drained, drainTimeout])) === 'timeout') {
          logger.warn(
            'http-transport',
            `Requests still running after ${HTTP_DRAIN_TIMEOUT_MS} ms, closing their connections`
          );
          // Not awaited: a connection that will not close must not hold up the database write.
          httpServer.stop(true).catch((error: unknown) => {
            logger.warn('http-transport', 'Closing the remaining connections failed', {
              error: toError(error).message,
            });
          });
        }
      } finally {
        clearTimeout(timer);
      }
    },
  });
}
