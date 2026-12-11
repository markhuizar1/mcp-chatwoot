import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import express from 'express';
import crypto from 'crypto';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { getServerConfig } from './utils/config.js';
import { logger } from './utils/logger.js';
import { SERVER_VERSION } from './utils/version.js';
import { createToolRegistry } from './tools/registry.js';
import { createMcpServer, createToolGate } from './tools/gate.js';
import { loadOAuthConfig, type OAuthConfig } from './oauth/config.js';
import { createOAuthServer, type OAuthListenerOptions } from './oauth/listener.js';
import { createRateLimiter } from './oauth/rate-limit.js';

const SESSION_TIMEOUT = 5 * 60 * 1000;

interface SessionEntry {
  transport: StreamableHTTPServerTransport;
  server: Server;
  lastActivity: number;
}

export interface HttpServers {
  /** Fixed-key listener (PORT). Never accepts JWTs. */
  main: HttpServer;
  /** OAuth listener (OAUTH_PORT); present only when OAUTH_* is configured. Never accepts AUTH_TOKEN. */
  oauth?: HttpServer;
}

export interface StartOptions {
  /** Test seams for the OAuth listener (JWKS download, clock, rate limit). */
  oauth?: OAuthListenerOptions;
}

function sha256(value: string): Buffer {
  return crypto.createHash('sha256').update(value).digest();
}

function listen(server: HttpServer, port: number, host?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

/**
 * Starts the HTTP transport. All configuration is validated BEFORE any port is opened:
 * - AUTH_TOKEN is mandatory unless MCP_HTTP_ALLOW_NO_AUTH=true is set explicitly;
 * - if any OAUTH_* variable is set, the whole OAuth configuration must be valid.
 */
export async function startHttpServers(options: StartOptions = {}): Promise<HttpServers> {
  const serverConfig = getServerConfig();

  if (!serverConfig.authToken) {
    if (!serverConfig.allowNoAuth) {
      throw new Error(
        'HTTP mode requires AUTH_TOKEN. Set AUTH_TOKEN, or set MCP_HTTP_ALLOW_NO_AUTH=true to run without authentication (not recommended).',
      );
    }
    logger.warn('MCP_HTTP_ALLOW_NO_AUTH=true: the /mcp endpoint is open to anyone who can reach it.');
  }

  const registry = createToolRegistry();
  const oauthConfig: OAuthConfig | null = loadOAuthConfig(process.env, {
    toolNames: registry.names,
    mainPort: serverConfig.port,
  });

  const gate = createToolGate(registry);
  const sessions = new Map<string, SessionEntry>();
  const app = express();

  // Never let a proxy or CDN cache any response (health, MCP or errors). Registered first so it
  // also covers body-parser errors and 404s.
  app.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.use(express.json());

  // CORS
  app.use((_req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, Accept, Mcp-Session-Id',
    );
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
    res.setHeader('Access-Control-Max-Age', '86400');
    next();
  });

  // Auth middleware for the MCP endpoint: the fixed AUTH_TOKEN only (JWTs are never accepted here)
  const expectedHash = serverConfig.authToken ? sha256(serverConfig.authToken) : undefined;
  // Brute-force limit: failed attempts (missing or invalid token) per client IP. Successful requests do not count.
  // MCP_AUTH_FAIL_LIMIT=0 disables it (no limiter is created). Behind a reverse proxy every client shares the proxy IP.
  const authFailures =
    serverConfig.authFailLimit > 0
      ? createRateLimiter({ max: serverConfig.authFailLimit, windowMs: 60_000 })
      : undefined;
  function authMiddleware(
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ): void {
    if (!expectedHash) {
      next(); // only reachable with MCP_HTTP_ALLOW_NO_AUTH=true
      return;
    }

    // Checked before the token, so a blocked IP gets no answer about its credentials.
    const clientKey = req.socket.remoteAddress ?? 'unknown';
    if (authFailures) {
      const blocked = authFailures.peek(clientKey);
      if (!blocked.allowed) {
        res.setHeader('Retry-After', String(blocked.retryAfterSeconds));
        res.status(429).json({ error: 'Too many requests' });
        return;
      }
    }

    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
    if (token !== undefined && crypto.timingSafeEqual(sha256(token), expectedHash)) {
      next();
      return;
    }

    const failure = authFailures?.hit(clientKey);
    if (failure && !failure.allowed) {
      res.setHeader('Retry-After', String(failure.retryAfterSeconds));
      res.status(429).json({ error: 'Too many requests' });
      return;
    }
    if (token === undefined) {
      res.status(401).json({ error: 'Missing Bearer token' });
      return;
    }
    res.status(401).json({ error: 'Invalid token' });
  }

  // Health check
  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      server: 'mcp-chatwoot',
      version: SERVER_VERSION,
      activeSessions: sessions.size,
      tools: gate.listTools().length,
    });
  });

  // MCP endpoint
  app.post('/mcp', authMiddleware, async (req, res) => {
    // Session ids are always generated by the server. A client may only continue a session that exists.
    const requestedId = req.headers['mcp-session-id'] as string | undefined;
    let sessionId: string;
    let session: SessionEntry | undefined;
    if (requestedId) {
      sessionId = requestedId;
      session = sessions.get(sessionId);
      if (!session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }
    } else {
      if (sessions.size >= serverConfig.maxSessions) {
        res.setHeader('Retry-After', '30');
        res.status(503).json({ error: 'Too many sessions' });
        return;
      }
      sessionId = crypto.randomUUID();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => sessionId,
      });
      const server = createMcpServer(gate);
      await server.connect(transport);

      session = { transport, server, lastActivity: Date.now() };
      sessions.set(sessionId, session);
      logger.info(`New session: ${sessionId.slice(0, 8)}...`);
    }

    session.lastActivity = Date.now();

    try {
      await session.transport.handleRequest(req, res, req.body);
    } catch (error) {
      logger.error(`Session ${sessionId.slice(0, 8)} request error`, error);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Internal server error' });
      }
    }
  });

  // Handle GET for SSE streams
  app.get('/mcp', authMiddleware, async (req, res) => {
    const sessionId = req.headers['mcp-session-id'] as string;
    const session = sessionId ? sessions.get(sessionId) : undefined;
    if (!session) {
      res.status(400).json({ error: 'No active session. Send POST /mcp first.' });
      return;
    }
    session.lastActivity = Date.now();
    try {
      await session.transport.handleRequest(req, res);
    } catch (error) {
      logger.error('SSE stream error', error);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Internal server error' });
      }
    }
  });

  // Handle DELETE for session cleanup
  app.delete('/mcp', authMiddleware, async (req, res) => {
    const sessionId = req.headers['mcp-session-id'] as string;
    const session = sessionId ? sessions.get(sessionId) : undefined;
    if (session) {
      await session.server.close();
      sessions.delete(sessionId);
      logger.info(`Session closed: ${sessionId.slice(0, 8)}...`);
    }
    res.status(200).json({ ok: true });
  });

  // Session cleanup interval
  setInterval(() => {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (now - session.lastActivity > SESSION_TIMEOUT) {
        session.server.close().catch(() => {});
        sessions.delete(id);
        logger.debug(`Session expired: ${id.slice(0, 8)}...`);
      }
    }
  }, 60_000).unref();

  const httpServer = createHttpServer(app);
  await listen(httpServer, serverConfig.port, serverConfig.host);
  // 0.0.0.0 listens on every interface; the log shows localhost for it.
  const logHost = serverConfig.host === '0.0.0.0' ? 'localhost' : serverConfig.host;
  logger.info(`HTTP server listening on ${serverConfig.host}:${serverConfig.port}`);
  logger.info(`Health: http://${logHost}:${serverConfig.port}/health`);
  logger.info(`MCP:    http://${logHost}:${serverConfig.port}/mcp`);
  logger.info(`Tools:  ${gate.listTools().length} total`);

  let oauth: HttpServer | undefined;
  if (oauthConfig) {
    oauth = createOAuthServer(oauthConfig, registry, options.oauth);
    try {
      await listen(oauth, oauthConfig.port);
    } catch (error) {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      throw error;
    }
    httpServer.once('close', () => oauth?.close());
    logger.info(`OAuth listener on port ${oauthConfig.port}: ${oauthConfig.allowedTools.size} tools`);
  }

  return { main: httpServer, oauth };
}

/** Backwards compatible entry point: starts the listeners and returns the fixed-key one. */
export async function startHttpServer(): Promise<HttpServer> {
  return (await startHttpServers()).main;
}
